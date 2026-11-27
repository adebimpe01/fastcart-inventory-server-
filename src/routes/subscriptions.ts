import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { requireAuth } from "../middleware/auth";
import { requirePermission } from "../middleware/permission";
import { PLANS, PlanKey, planOf } from "../config/plans";

export const subscriptionsRouter = Router();
subscriptionsRouter.use(requireAuth, requirePermission("billing.manage"));

const testMode = () => process.env.BILLING_MODE === "test";

subscriptionsRouter.get("/", async (req, res) => {
  const { businessId } = req.user!;
  const [biz, storesUsed, logs] = await Promise.all([
    prisma.business.findUnique({ where: { id: businessId }, select: { plan: true, planExpiresAt: true } }),
    prisma.store.count({ where: { businessId, active: true } }),
    prisma.auditLog.findMany({ where: { businessId, action: "subscription.change" }, orderBy: { createdAt: "desc" }, take: 10 }),
  ]);
  res.json({
    plan: biz!.plan, planExpiresAt: biz!.planExpiresAt, storesUsed, testMode: testMode(),
    plans: (Object.keys(PLANS) as PlanKey[]).map((key) => ({ key, ...PLANS[key] })),
    history: logs.map((l) => ({ id: l.id, createdAt: l.createdAt, ...((l.meta as any) ?? {}) })),
  });
});

// TEST MODE ONLY: switches plan without taking payment. In production this is replaced by a
// payment-provider (e.g. Paystack) checkout + webhook that calls the same "set plan" logic.
subscriptionsRouter.post("/change", async (req, res) => {
  if (!testMode()) return res.status(503).json({ error: "Online payments aren't enabled yet, so plans can't be changed." });
  const p = z.object({ plan: z.enum(["BASIC", "PRO", "ENTERPRISE"]) }).safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: "Choose a valid plan" });

  const { businessId } = req.user!;
  const biz = await prisma.business.findUnique({ where: { id: businessId }, select: { plan: true } });
  if (biz!.plan === p.data.plan) return res.status(400).json({ error: "You're already on this plan" });

  const max = planOf(p.data.plan).maxStores;
  const used = await prisma.store.count({ where: { businessId, active: true } });
  if (max !== null && used > max)
    return res.status(400).json({ error: `You have ${used} active stores, but ${planOf(p.data.plan).name} allows ${max}. Deactivate ${used - max} store${used - max > 1 ? "s" : ""} first.` });

  const updated = await prisma.business.update({
    where: { id: businessId }, data: { plan: p.data.plan, planExpiresAt: new Date(Date.now() + 30 * 86_400_000) },
    select: { plan: true, planExpiresAt: true },
  });
  await prisma.auditLog.create({ data: { businessId, userId: req.user!.id, action: "subscription.change", entity: "Business", entityId: businessId, meta: { from: biz!.plan, to: p.data.plan, test: true } } });
  res.json(updated);
});
