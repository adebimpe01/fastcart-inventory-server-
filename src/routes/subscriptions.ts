import crypto from "crypto";
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { requireAuth } from "../middleware/auth";
import { requirePermission } from "../middleware/permission";
import { PLANS, PlanKey, planOf } from "../config/plans";

export const subscriptionsRouter = Router();

const testMode = () => process.env.BILLING_MODE === "test";
const paystackKey = () => process.env.PAYSTACK_SECRET_KEY ?? "";
const onlineEnabled = () => Boolean(paystackKey());

async function applyPlanChange(businessId: string, plan: PlanKey, userId: string | null, meta: Record<string, any>) {
  const biz = await prisma.business.findUnique({ where: { id: businessId }, select: { plan: true } });
  if (!biz) throw new Error("Business not found");

  const max = planOf(plan).maxStores;
  const used = await prisma.store.count({ where: { businessId, active: true } });
  if (max !== null && used > max) {
    throw new Error(`You have ${used} active stores, but ${planOf(plan).name} allows ${max}. Deactivate ${used - max} store${used - max > 1 ? "s" : ""} first.`);
  }

  const updated = await prisma.business.update({
    where: { id: businessId },
    data: { plan, planExpiresAt: new Date(Date.now() + 30 * 86_400_000) },
    select: { plan: true, planExpiresAt: true },
  });
  await prisma.auditLog.create({
    data: {
      businessId,
      userId,
      action: "subscription.change",
      entity: "Business",
      entityId: businessId,
      meta: { from: biz.plan, to: plan, ...meta },
    },
  });
  return updated;
}

// Paystack webhook (unauthenticated; verified via x-paystack-signature HMAC SHA-512)
subscriptionsRouter.post("/webhook", async (req: any, res) => {
  const secret = paystackKey();
  if (!secret) return res.status(503).json({ error: "Paystack not configured" });

  const sig = req.headers["x-paystack-signature"];
  const raw = req.rawBody ? req.rawBody : Buffer.from(JSON.stringify(req.body ?? {}));
  const expected = crypto.createHmac("sha512", secret).update(raw).digest("hex");
  if (!sig || sig !== expected) return res.status(401).json({ error: "Invalid signature" });

  const event = req.body;
  if (event?.event === "charge.success") {
    const meta = event.data?.metadata;
    const businessId = meta?.businessId;
    const plan = meta?.plan as PlanKey | undefined;
    if (businessId && plan && plan in PLANS) {
      await applyPlanChange(businessId, plan, meta?.userId ?? null, { provider: "paystack", reference: event.data.reference }).catch(() => {});
    }
  }
  res.json({ received: true });
});

subscriptionsRouter.use(requireAuth, requirePermission("billing.manage"));

subscriptionsRouter.get("/", async (req, res) => {
  const { businessId } = req.user!;
  const [biz, storesUsed, logs] = await Promise.all([
    prisma.business.findUnique({ where: { id: businessId }, select: { plan: true, planExpiresAt: true } }),
    prisma.store.count({ where: { businessId, active: true } }),
    prisma.auditLog.findMany({ where: { businessId, action: "subscription.change" }, orderBy: { createdAt: "desc" }, take: 10 }),
  ]);
  res.json({
    plan: biz!.plan,
    planExpiresAt: biz!.planExpiresAt,
    storesUsed,
    testMode: testMode(),
    onlinePayments: onlineEnabled(),
    plans: (Object.keys(PLANS) as PlanKey[]).map((key) => ({ key, ...PLANS[key] })),
    history: logs.map((l) => ({ id: l.id, createdAt: l.createdAt, ...((l.meta as any) ?? {}) })),
  });
});

// TEST MODE ONLY: switches plan without taking payment.
subscriptionsRouter.post("/change", async (req, res) => {
  if (!testMode()) return res.status(503).json({ error: "Test mode is disabled. Use online checkout to switch plans." });
  const p = z.object({ plan: z.enum(["BASIC", "PRO", "ENTERPRISE"]) }).safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: "Choose a valid plan" });

  const { businessId } = req.user!;
  const biz = await prisma.business.findUnique({ where: { id: businessId }, select: { plan: true } });
  if (biz!.plan === p.data.plan) return res.status(400).json({ error: "You're already on this plan" });

  try {
    const updated = await applyPlanChange(businessId, p.data.plan, req.user!.id, { test: true });
    res.json(updated);
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
});

// PAYSTACK CHECKOUT: initialize payment & return authorization_url
subscriptionsRouter.post("/checkout", async (req, res) => {
  const secret = paystackKey();
  if (!secret) return res.status(503).json({ error: "Online payments aren't configured yet." });

  const p = z.object({ plan: z.enum(["BASIC", "PRO", "ENTERPRISE"]) }).safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: "Choose a valid plan" });

  const { businessId, id: userId } = req.user!;
  const [biz, user, used] = await Promise.all([
    prisma.business.findUnique({ where: { id: businessId }, select: { plan: true } }),
    prisma.user.findUnique({ where: { id: userId }, select: { email: true } }),
    prisma.store.count({ where: { businessId, active: true } }),
  ]);
  if (biz!.plan === p.data.plan) return res.status(400).json({ error: "You're already on this plan" });

  const target = planOf(p.data.plan);
  if (target.maxStores !== null && used > target.maxStores) {
    return res.status(400).json({ error: `You have ${used} active stores, but ${target.name} allows ${target.maxStores}. Deactivate ${used - target.maxStores} store${used - target.maxStores > 1 ? "s" : ""} first.` });
  }

  const callbackUrl = `${(process.env.CLIENT_URL ?? "http://localhost:3000").replace(/\/$/, "")}/subscriptions`;
  const resp = await fetch("https://api.paystack.co/transaction/initialize", {
    method: "POST",
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      email: user?.email,
      amount: target.price * 100, // kobo
      callback_url: callbackUrl,
      metadata: { businessId, userId, plan: p.data.plan },
    }),
  });
  const payload: any = await resp.json().catch(() => null);
  if (!resp.ok || !payload?.status) {
    return res.status(502).json({ error: payload?.message ?? "Could not start Paystack checkout" });
  }
  res.json({ authorizationUrl: payload.data.authorization_url, reference: payload.data.reference });
});

// PAYSTACK VERIFY: verify transaction reference on redirect
subscriptionsRouter.post("/verify", async (req, res) => {
  const secret = paystackKey();
  if (!secret) return res.status(503).json({ error: "Online payments aren't configured yet." });

  const p = z.object({ reference: z.string().min(1) }).safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: "Missing payment reference" });

  const resp = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(p.data.reference)}`, {
    headers: { Authorization: `Bearer ${secret}` },
  });
  const payload: any = await resp.json().catch(() => null);
  if (!resp.ok || !payload?.status || payload.data?.status !== "success") {
    return res.status(400).json({ error: "Payment was not completed" });
  }

  const meta = payload.data?.metadata;
  if (meta?.businessId !== req.user!.businessId || !(meta?.plan in PLANS)) {
    return res.status(403).json({ error: "Payment metadata mismatch" });
  }

  try {
    const updated = await applyPlanChange(req.user!.businessId, meta.plan as PlanKey, req.user!.id, {
      provider: "paystack",
      reference: p.data.reference,
    });
    res.json(updated);
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
});
