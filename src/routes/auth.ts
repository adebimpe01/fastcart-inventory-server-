import { Router } from "express";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { ROLE_DEFAULTS } from "../config/permissions";
import { clearAuthCookies, setAuthCookies, verifyRefresh } from "../services/tokens";
import rateLimit from "express-rate-limit";
import { sendPasswordResetEmail, sendVerificationEmail } from "../services/mailer";
import { requireAuth } from "../middleware/auth";

export const authRouter = Router();

const registerSchema = z.object({
  fullName: z.string().min(2),
  businessName: z.string().min(2),
  email: z.string().email(),
  password: z.string().min(8),
  businessType: z.enum(["SUPERMARKET", "PHARMACY", "BOTH"]).default("SUPERMARKET"),
});

// Business owner registers: creates Business + main Store + Owner user.
authRouter.post("/register", async (req, res) => {
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const d = parsed.data;
  const email = d.email.toLowerCase();

  if (await prisma.user.findUnique({ where: { email } }))
    return res.status(409).json({ error: "Email already registered" });

  const verifyToken = crypto.randomBytes(32).toString("hex");
  const passwordHash = await bcrypt.hash(d.password, 12);

  await prisma.$transaction(async (tx) => {
    const business = await tx.business.create({ data: { name: d.businessName, type: d.businessType } });
    const store = await tx.store.create({ data: { businessId: business.id, name: "Main Store", isMain: true } });
    await tx.user.create({
      data: {
        businessId: business.id, storeId: store.id, fullName: d.fullName, email, passwordHash,
        role: "OWNER", permissions: ROLE_DEFAULTS.OWNER, verifyToken, status: "ACTIVE",
      },
    });
  });

  void sendVerificationEmail(email, d.fullName, `${process.env.CLIENT_URL}/verify-email?token=${verifyToken}`);
  res.status(201).json({ message: "Account created. Check your email to verify." });
});

authRouter.post("/verify-email", async (req, res) => {
  const token = String(req.body?.token ?? "");
  const user = await prisma.user.findUnique({ where: { verifyToken: token } });
  if (!user) return res.status(400).json({ error: "Invalid token" });
  await prisma.user.update({ where: { id: user.id }, data: { emailVerified: true, verifyToken: null } });
  res.json({ message: "Email verified" });
});

authRouter.post("/login", async (req, res) => {
  const p = z.object({ email: z.string().email(), password: z.string(), remember: z.boolean().optional() })
    .safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: "Invalid input" });

  const user = await prisma.user.findUnique({ where: { email: p.data.email.toLowerCase() } });
  const ok = user && (await bcrypt.compare(p.data.password, user.passwordHash));
  if (!user || !ok) return res.status(401).json({ error: "Invalid email or password" });
  if (!user.emailVerified) return res.status(403).json({ error: "Please verify your email first" });
  if (user.status !== "ACTIVE") return res.status(403).json({ error: "Account is not active" });

  await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
  setAuthCookies(res, { sub: user.id, businessId: user.businessId, storeId: user.storeId, tv: user.tokenVersion },
    p.data.remember);
  res.json({ message: "Logged in" });
});

authRouter.post("/refresh", async (req, res) => {
  try {
    const payload = verifyRefresh(req.cookies?.fc_refresh);
    const user = await prisma.user.findUnique({ where: { id: payload.sub } });
    if (!user || user.tokenVersion !== payload.tv || user.status !== "ACTIVE") throw new Error();
    setAuthCookies(res, { sub: user.id, businessId: user.businessId, storeId: user.storeId, tv: user.tokenVersion });
    res.json({ message: "Refreshed" });
  } catch {
    clearAuthCookies(res);
    res.status(401).json({ error: "Please log in again" });
  }
});

authRouter.post("/logout", (_req, res) => { clearAuthCookies(res); res.json({ message: "Logged out" }); });

authRouter.get("/me", requireAuth, async (req, res) => {
  const u = await prisma.user.findUnique({
    where: { id: req.user!.id },
    select: { id: true, fullName: true, email: true, role: true, permissions: true, storeId: true,
      business: { select: { id: true, name: true, plan: true, type: true } } },
  });
  res.json(u);
});


// ---------------- Email-powered account flows ----------------
const strict = rateLimit({ windowMs: 15 * 60 * 1000, limit: 8 });
const sha256 = (t: string) => crypto.createHash("sha256").update(t).digest("hex");
const GENERIC = "If that email belongs to an account, we've sent instructions to it.";

// Replies are identical whether or not the account exists, so nobody can use these to find out who is registered.
authRouter.post("/resend-verification", strict, async (req, res) => {
  const email = String(req.body?.email ?? "").toLowerCase().trim();
  const user = email ? await prisma.user.findUnique({ where: { email } }) : null;
  if (user && !user.emailVerified) {
    const verifyToken = crypto.randomBytes(32).toString("hex");
    await prisma.user.update({ where: { id: user.id }, data: { verifyToken } });
    void sendVerificationEmail(user.email, user.fullName, `${process.env.CLIENT_URL}/verify-email?token=${verifyToken}`);
  }
  res.json({ message: GENERIC });
});

authRouter.post("/forgot-password", strict, async (req, res) => {
  const email = String(req.body?.email ?? "").toLowerCase().trim();
  const user = email ? await prisma.user.findUnique({ where: { email } }) : null;
  if (user && user.status === "ACTIVE") {
    const token = crypto.randomBytes(32).toString("hex");
    // Only a hash is stored, so a leaked database can't be used to reset anyone's password.
    await prisma.user.update({ where: { id: user.id }, data: { resetToken: sha256(token), resetExpires: new Date(Date.now() + 60 * 60 * 1000) } });
    void sendPasswordResetEmail(user.email, user.fullName, `${process.env.CLIENT_URL}/reset-password?token=${token}`);
  }
  res.json({ message: GENERIC });
});

authRouter.post("/reset-password", strict, async (req, res) => {
  const p = z.object({ token: z.string().min(10), password: z.string().min(8, "Password must be at least 8 characters") }).safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message ?? "Invalid request" });
  const user = await prisma.user.findFirst({ where: { resetToken: sha256(p.data.token), resetExpires: { gt: new Date() } } });
  if (!user) return res.status(400).json({ error: "This reset link is invalid or has expired. Please request a new one." });
  await prisma.user.update({
    where: { id: user.id },
    data: {
      passwordHash: await bcrypt.hash(p.data.password, 12), resetToken: null, resetExpires: null,
      emailVerified: true,          // they just proved they own this inbox
      tokenVersion: { increment: 1 }, // signs the account out everywhere
    },
  });
  res.json({ message: "Password updated. You can now sign in." });
});
