import { Router } from "express";
import bcrypt from "bcryptjs";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { requireAuth } from "../middleware/auth";
import { requirePermission } from "../middleware/permission";
import { setAuthCookies } from "../services/tokens";

export const settingsRouter = Router();
settingsRouter.use(requireAuth);

settingsRouter.get("/", async (req, res) => {
  const u = await prisma.user.findUnique({
    where: { id: req.user!.id },
    select: { fullName: true, email: true, phone: true, role: true, lastLoginAt: true,
      business: { select: { name: true, type: true, phone: true, email: true, address: true, plan: true } } },
  });
  res.json(u);
});

// ---- Business profile (settings.manage) ----
settingsRouter.patch("/business", requirePermission("settings.manage"), async (req, res) => {
  const p = z.object({
    name: z.string().trim().min(2, "Business name is required").max(100),
    type: z.enum(["SUPERMARKET", "PHARMACY", "BOTH"]),
    phone: z.string().trim().max(30).optional().nullable(),
    email: z.string().trim().email("Enter a valid business email").optional().nullable().or(z.literal("")),
    address: z.string().trim().max(200).optional().nullable(),
  }).safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message ?? "Invalid input" });
  const d = p.data;
  const b = await prisma.business.update({
    where: { id: req.user!.businessId },
    data: { name: d.name, type: d.type, phone: d.phone || null, email: d.email || null, address: d.address || null },
    select: { name: true, type: true, phone: true, email: true, address: true, plan: true },
  });
  await prisma.auditLog.create({ data: { businessId: req.user!.businessId, userId: req.user!.id, action: "settings.business" } });
  res.json(b);
});

// ---- My profile (everyone) ----
settingsRouter.patch("/profile", async (req, res) => {
  const p = z.object({ fullName: z.string().trim().min(2, "Enter your name"), phone: z.string().trim().max(30).optional().nullable() }).safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message ?? "Invalid input" });
  const u = await prisma.user.update({ where: { id: req.user!.id }, data: { fullName: p.data.fullName, phone: p.data.phone || null }, select: { fullName: true, phone: true } });
  res.json(u);
});

// ---- Security ----
// Changing the password signs out every OTHER device (tokenVersion bump) but keeps this one signed in.
settingsRouter.post("/change-password", rateLimit({ windowMs: 15 * 60 * 1000, limit: 20 }), async (req, res) => {
  const p = z.object({ currentPassword: z.string().min(1, "Enter your current password"), newPassword: z.string().min(8, "New password must be at least 8 characters") }).safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message ?? "Invalid input" });
  const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
  if (!user || !(await bcrypt.compare(p.data.currentPassword, user.passwordHash))) return res.status(400).json({ error: "Your current password is incorrect" });
  if (p.data.currentPassword === p.data.newPassword) return res.status(400).json({ error: "Choose a password different from your current one" });

  const updated = await prisma.user.update({ where: { id: user.id }, data: { passwordHash: await bcrypt.hash(p.data.newPassword, 12), tokenVersion: { increment: 1 } } });
  await prisma.auditLog.create({ data: { businessId: user.businessId, userId: user.id, action: "security.passwordChanged" } });
  setAuthCookies(res, { sub: updated.id, businessId: updated.businessId, storeId: updated.storeId, tv: updated.tokenVersion });
  res.json({ message: "Password changed. Other devices were signed out." });
});

settingsRouter.post("/sign-out-others", async (req, res) => {
  const updated = await prisma.user.update({ where: { id: req.user!.id }, data: { tokenVersion: { increment: 1 } } });
  setAuthCookies(res, { sub: updated.id, businessId: updated.businessId, storeId: updated.storeId, tv: updated.tokenVersion });
  res.json({ message: "Signed out of all other devices." });
});
