import { Router } from "express";
import { z } from "zod";
import { resolveStore } from "../lib/store";
import { requireAuth } from "../middleware/auth";
import { requirePermission } from "../middleware/permission";
import { buildAiSnapshot, buildInsightCards, generateAiReply } from "../services/aiEngine";

export const aiRouter = Router();

aiRouter.use(requireAuth, requirePermission("ai.use"));

const activeProvider = () =>
  process.env.GEMINI_API_KEY ? "gemini" : process.env.OPENAI_API_KEY ? "openai" : "builtin";

aiRouter.get("/insights", async (req, res) => {
  const user = req.user!;
  const storeId = await resolveStore(req);
  const snapshot = await buildAiSnapshot(user, storeId);

  if (!snapshot) {
    return res.status(404).json({ error: "Business or store not found" });
  }

  const insights = buildInsightCards(snapshot);

  res.json({
    success: true,
    provider: activeProvider(),
    business: snapshot.business,
    store: snapshot.store,
    permissions: snapshot.permissions,
    insights,
    metrics: {
      totalProducts: snapshot.inventory.totalProducts,
      outOfStock: snapshot.inventory.outOfStock.length,
      lowStock: snapshot.inventory.lowStock.length,
      expired: snapshot.inventory.expired.length,
      expiringSoon: snapshot.inventory.expiringSoon.length,
      pendingOrders: snapshot.inventory.pendingOrders.length,
      orders7d: snapshot.sales?.orders7d ?? null,
      revenue30d: snapshot.financials?.revenue30d ?? null,
      margin30d: snapshot.financials?.margin30d ?? null,
    },
  });
});

const chatSchema = z.object({
  message: z.string().trim().min(1, "Enter a question").max(1000),
  history: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        content: z.string().max(4000),
      })
    )
    .max(12)
    .default([]),
});

aiRouter.post("/chat", async (req, res) => {
  const parsed = chatSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid message" });
  }

  const user = req.user!;
  const storeId = await resolveStore(req);
  const snapshot = await buildAiSnapshot(user, storeId);

  if (!snapshot) {
    return res.status(404).json({ error: "Business or store not found" });
  }

  const result = await generateAiReply(parsed.data.message, parsed.data.history, snapshot);
  res.json(result);
});
