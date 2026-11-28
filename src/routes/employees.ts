import { Router } from "express";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { AuthUser, requireAuth } from "../middleware/auth";
import { requirePermission } from "../middleware/permission";
import { PERMISSION_GROUPS, ROLE_DEFAULTS, isValidPermission } from "../config/permissions";
import { sendInviteEmail } from "../services/mailer";

export const employeesRouter = Router();
export const invitationsRouter = Router();

const roleEnum = z.enum(["ADMIN", "MANAGER", "CASHIER", "SALES_REP", "STOREKEEPER", "PHARMACIST"]);
const manage = [requireAuth, requirePermission("employees.manage")];

// Privilege-escalation guard: only the owner can hand out permissions they don't hold themselves.
const grantable = (actor: AuthUser, perms: string[]) =>
  actor.role === "OWNER" ? perms : perms.filter((p) => actor.permissions.includes(p));

// ---- Permission catalogue + role defaults (single source of truth for the UI) ----
employeesRouter.get("/permissions/catalogue", requireAuth, (_req, res) => {
  res.json({ groups: PERMISSION_GROUPS, roleDefaults: ROLE_DEFAULTS });
});

// ---- Summary cards ----
employeesRouter.get("/stats", ...manage, async (req, res) => {
  const { businessId } = req.user!;
  const [byStatus, pendingInvites] = await Promise.all([
    prisma.user.groupBy({ by: ["status"], where: { businessId }, _count: { _all: true } }),
    prisma.invitation.count({ where: { businessId, acceptedAt: null, expiresAt: { gt: new Date() } } }),
  ]);
  const n = (s: string) => byStatus.find((r) => r.status === s)?._count._all ?? 0;
  res.json({
    total: byStatus.reduce((a, r) => a + r._count._all, 0),
    active: n("ACTIVE"), onLeave: n("ON_LEAVE"), suspended: n("SUSPENDED"), pendingInvites,
  });
});

// ---- Pending invitations ----
employeesRouter.get("/invitations", ...manage, async (req, res) => {
  const rows = await prisma.invitation.findMany({
    where: { businessId: req.user!.businessId, acceptedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: "desc" },
  });
  res.json(rows.map((i) => ({ id: i.id, email: i.email, fullName: i.fullName, role: i.role, storeId: i.storeId, expiresAt: i.expiresAt, createdAt: i.createdAt })));
});

employeesRouter.delete("/invitations/:id", ...manage, async (req, res) => {
  const inv = await prisma.invitation.findFirst({ where: { id: req.params.id, businessId: req.user!.businessId, acceptedAt: null } });
  if (!inv) return res.status(404).json({ error: "Invitation not found" });
  await prisma.invitation.delete({ where: { id: inv.id } });
  res.json({ message: "Invitation cancelled" });
});

// ---- Resend an invitation email (also gives it a fresh 7 days) ----
employeesRouter.post("/invitations/:id/resend", ...manage, async (req, res) => {
  const { businessId, id: actorId } = req.user!;
  const inv = await prisma.invitation.findFirst({ where: { id: req.params.id, businessId, acceptedAt: null } });
  if (!inv) return res.status(404).json({ error: "Invitation not found" });
  await prisma.invitation.update({ where: { id: inv.id }, data: { expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000) } });
  const [biz, inviter] = await Promise.all([
    prisma.business.findUnique({ where: { id: businessId }, select: { name: true } }),
    prisma.user.findUnique({ where: { id: actorId }, select: { fullName: true } }),
  ]);
  const inviteUrl = `${process.env.CLIENT_URL}/accept-invite?token=${inv.token}`;

  const delivery = await sendInviteEmail(inv.email, {
    inviter: inviter?.fullName ?? "Your administrator",
    business: biz?.name ?? "your business",
    role: inv.role,
    url: inviteUrl,
  });

  res.json({
    message: delivery === "sent"
      ? "Invitation email sent successfully."
      : "Invitation renewed, but the email could not be sent. Copy and share the invitation link manually.",
    delivery,
    inviteUrl,
  });
});

// ---- List (tenant-scoped, filterable, paginated) ----
employeesRouter.get("/", ...manage, async (req, res) => {
  const { search = "", role, storeId, status, page = "1", pageSize = "10" } = req.query as Record<string, string>;
  const where = {
    businessId: req.user!.businessId,
    ...(role && { role: role as any }),
    ...(storeId && { storeId }),
    ...(status && { status: status as any }),
    ...(search && {
      OR: [
        { fullName: { contains: search, mode: "insensitive" as const } },
        { email: { contains: search, mode: "insensitive" as const } },
      ]
    }),
  };
  const take = Math.min(Math.max(Number(pageSize) || 10, 1), 100);
  const pg = Math.max(Number(page) || 1, 1);
  const [total, items] = await Promise.all([
    prisma.user.count({ where }),
    prisma.user.findMany({
      where, take, skip: (pg - 1) * take, orderBy: { createdAt: "desc" },
      select: {
        id: true, fullName: true, email: true, phone: true, role: true, status: true,
        permissions: true, createdAt: true, store: { select: { id: true, name: true } }
      },
    }),
  ]);
  res.json({ total, page: pg, pageSize: take, items });
});

// ---- One employee (+ recent activity) ----
employeesRouter.get("/:id", ...manage, async (req, res) => {
  const { businessId } = req.user!;
  const u = await prisma.user.findFirst({
    where: { id: req.params.id, businessId },
    select: {
      id: true, fullName: true, email: true, phone: true, role: true, status: true, permissions: true,
      createdAt: true, lastLoginAt: true, store: { select: { id: true, name: true } }
    },
  });
  if (!u) return res.status(404).json({ error: "Employee not found" });
  const activity = await prisma.auditLog.findMany({
    where: { businessId, userId: u.id }, orderBy: { createdAt: "desc" }, take: 15,
    select: { id: true, action: true, createdAt: true },
  });
  res.json({ ...u, activity });
});

// ---- Update role / store / status / permissions ----
employeesRouter.patch("/:id", ...manage, async (req, res) => {
  const p = z.object({
    role: roleEnum.optional(),
    storeId: z.string().optional(),
    status: z.enum(["ACTIVE", "ON_LEAVE", "SUSPENDED"]).optional(),
    permissions: z.array(z.string()).optional(),
    resetToRoleDefaults: z.boolean().optional(),
  }).safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: "Invalid input" });

  const actor = req.user!;
  const target = await prisma.user.findFirst({ where: { id: req.params.id, businessId: actor.businessId } });
  if (!target) return res.status(404).json({ error: "Employee not found" });
  if (target.role === "OWNER") return res.status(403).json({ error: "The owner can't be modified" });
  if (target.id === actor.id) return res.status(403).json({ error: "You can't change your own access" });
  if (actor.role !== "OWNER" && (target.role === "ADMIN" || p.data.role === "ADMIN"))
    return res.status(403).json({ error: "Only the owner can manage admins" });

  const d = p.data;
  const newRole = (d.role ?? target.role) as keyof typeof ROLE_DEFAULTS;
  let permissions: string[] | undefined;
  if (d.permissions) permissions = grantable(actor, d.permissions.filter(isValidPermission));
  else if (d.resetToRoleDefaults || (d.role && d.role !== target.role)) permissions = grantable(actor, ROLE_DEFAULTS[newRole]);

  if (d.storeId) {
    const store = await prisma.store.findFirst({ where: { id: d.storeId, businessId: actor.businessId } });
    if (!store) return res.status(400).json({ error: "Invalid store" });
  }

  const updated = await prisma.user.update({
    where: { id: target.id },
    data: {
      ...(d.role && { role: d.role }), ...(d.storeId && { storeId: d.storeId }),
      ...(d.status && { status: d.status }), ...(permissions && { permissions }),
      tokenVersion: { increment: 1 }, // existing sessions end so the new access applies immediately
    },
    select: { id: true, role: true, status: true, permissions: true },
  });
  await prisma.auditLog.create({
    data: {
      businessId: actor.businessId, userId: actor.id,
      action: "employee.update", entity: "User", entityId: target.id, meta: d as any
    }
  });
  res.json(updated);
});

// ---- Invite ----
employeesRouter.post("/invite", ...manage, async (req, res) => {
  const p = z.object({
    fullName: z.string().min(2).optional(),
    email: z.string().email(),
    role: roleEnum,
    storeId: z.string(),
    permissions: z.array(z.string()).optional(),
  }).safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: "Enter a valid email, role and store" });
  const d = p.data;
  const actor = req.user!;
  const email = d.email.toLowerCase();

  if (d.role === "ADMIN" && actor.role !== "OWNER") return res.status(403).json({ error: "Only the owner can invite admins" });
  const store = await prisma.store.findFirst({ where: { id: d.storeId, businessId: actor.businessId } });
  if (!store) return res.status(400).json({ error: "Invalid store" });
  if (await prisma.user.findUnique({ where: { email } })) return res.status(409).json({ error: "This email already has an account" });
  await prisma.invitation.deleteMany({ where: { businessId: actor.businessId, email, acceptedAt: null } });

  const token = crypto.randomBytes(32).toString("hex");
  const permissions = grantable(actor, d.permissions ? d.permissions.filter(isValidPermission) : ROLE_DEFAULTS[d.role]);
  await prisma.invitation.create({
    data: {
      businessId: actor.businessId, storeId: d.storeId, email, fullName: d.fullName,
      role: d.role, permissions, token, expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000)
    },
  });
  const [biz, inviter] = await Promise.all([
    prisma.business.findUnique({ where: { id: actor.businessId }, select: { name: true } }),
    prisma.user.findUnique({ where: { id: actor.id }, select: { fullName: true } }),
  ]);
  const inviteUrl = `${process.env.CLIENT_URL}/accept-invite?token=${token}`;

  const delivery = await sendInviteEmail(email, {
    inviter: inviter?.fullName ?? "Your administrator",
    business: biz?.name ?? "your business",
    role: d.role,
    url: inviteUrl,
  });

  res.status(201).json({
    message: delivery === "sent"
      ? "Invitation created and email sent successfully."
      : "Invitation created successfully, but the email could not be sent. Copy and share the invitation link manually.",
    delivery,
    inviteUrl,
  });
});

// ---- Public invitation endpoints ----
invitationsRouter.get("/:token", async (req, res) => {
  const inv = await prisma.invitation.findUnique({ where: { token: req.params.token }, include: { business: { select: { name: true } } } });
  if (!inv || inv.acceptedAt || inv.expiresAt < new Date()) return res.status(404).json({ error: "Invitation invalid or expired" });
  res.json({ email: inv.email, fullName: inv.fullName, role: inv.role, business: inv.business.name });
});

invitationsRouter.post("/:token/accept", async (req, res) => {
  const p = z.object({ fullName: z.string().min(2), password: z.string().min(8), phone: z.string().optional() }).safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: "Enter your name and a password of at least 8 characters" });
  const inv = await prisma.invitation.findUnique({ where: { token: req.params.token } });
  if (!inv || inv.acceptedAt || inv.expiresAt < new Date()) return res.status(404).json({ error: "Invitation invalid or expired" });

  await prisma.$transaction([
    prisma.user.create({
      data: {
        businessId: inv.businessId, storeId: inv.storeId, fullName: p.data.fullName, phone: p.data.phone,
        email: inv.email, passwordHash: await bcrypt.hash(p.data.password, 12),
        role: inv.role, permissions: inv.permissions, emailVerified: true, status: "ACTIVE"
      }
    }),
    prisma.invitation.update({ where: { id: inv.id }, data: { acceptedAt: new Date() } }),
  ]);
  res.status(201).json({ message: "Account created. You can now log in." });
});
