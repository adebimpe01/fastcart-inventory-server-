import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { requireAuth } from "../middleware/auth";
import { requirePermission } from "../middleware/permission";
import { requireAnyPermission } from "../middleware/anyPermission";
import { planOf } from "../config/plans";

export const storesRouter = Router();

// Returns an error message if the business's plan has no room for another active store.
async function storeLimitMessage(businessId: string) {
  const biz = await prisma.business.findUnique({ where: { id: businessId }, select: { plan: true } });
  const plan = planOf(biz!.plan);
  if (plan.maxStores === null) return null;
  const used = await prisma.store.count({ where: { businessId, active: true } });
  return used >= plan.maxStores
    ? `Your ${plan.name} plan allows ${plan.maxStores} store${plan.maxStores > 1 ? "s" : ""}. Upgrade your plan to add more.`
    : null;
}
storesRouter.use(requireAuth);

const storeSchema = z.object({
  name: z.string().trim().min(1, "Store name is required").max(80),
  location: z.string().trim().max(120).optional().nullable(),
  managerId: z.string().optional().nullable(),
});

async function validManager(businessId: string, managerId?: string | null) {
  if (!managerId) return true;
  return !!(await prisma.user.findFirst({ where: { id: managerId, businessId, status: "ACTIVE" } }));
}

// Dropdowns get {id,name,isMain} of active stores. Users with stores.manage also get
// manager / employee count / revenue, and can pass ?all=1 to include inactive stores.
storesRouter.get("/", requireAnyPermission("employees.manage", "stores.manage", "inventory.view"), async (req, res) => {
  const u = req.user!;
  const full = u.role === "OWNER" || u.permissions.includes("stores.manage");
  const all = full && req.query.all === "1";

  const stores = await prisma.store.findMany({
    where: { businessId: u.businessId, ...(all ? {} : { active: true }) },
    orderBy: [{ isMain: "desc" }, { name: "asc" }],
    include: { _count: { select: { users: { where: { status: { not: "SUSPENDED" } } } } } },
  });
  if (!full) return res.json(stores.map((s) => ({ id: s.id, name: s.name, isMain: s.isMain })));

  const managerIds = stores.map((s) => s.managerId).filter(Boolean) as string[];
  const [managers, revenue] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: managerIds }, businessId: u.businessId }, select: { id: true, fullName: true } }),
    prisma.sale.groupBy({ by: ["storeId"], where: { businessId: u.businessId }, _sum: { total: true } }),
  ]);
  const mById = new Map(managers.map((m) => [m.id, m]));
  const rById = new Map(revenue.map((r) => [r.storeId, Number(r._sum.total ?? 0)]));

  res.json(stores.map((s) => ({
    id: s.id, name: s.name, isMain: s.isMain, active: s.active, location: s.location,
    manager: s.managerId ? mById.get(s.managerId) ?? null : null,
    employeeCount: s._count.users, revenue: rById.get(s.id) ?? 0,
  })));
});

// People who can be made store manager.
storesRouter.get("/managers", requirePermission("stores.manage"), async (req, res) => {
  res.json(await prisma.user.findMany({
    where: { businessId: req.user!.businessId, status: "ACTIVE", role: { in: ["OWNER", "ADMIN", "MANAGER"] } },
    orderBy: { fullName: "asc" }, select: { id: true, fullName: true, role: true },
  }));
});

storesRouter.post("/", requirePermission("stores.manage"), async (req, res) => {
  const p = storeSchema.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message ?? "Invalid input" });
  const { businessId } = req.user!;
  if (!(await validManager(businessId, p.data.managerId))) return res.status(400).json({ error: "Invalid manager" });
  const dup = await prisma.store.findFirst({ where: { businessId, name: { equals: p.data.name, mode: "insensitive" } } });
  if (dup) return res.status(409).json({ error: "You already have a store with that name" });

  const limitMsg = await storeLimitMessage(businessId);
  if (limitMsg) return res.status(403).json({ error: limitMsg });
  const s = await prisma.store.create({ data: { businessId, name: p.data.name, location: p.data.location || null, managerId: p.data.managerId || null } });
  await prisma.auditLog.create({ data: { businessId, userId: req.user!.id, action: "store.create", entity: "Store", entityId: s.id } });
  res.status(201).json(s);
});

storesRouter.patch("/:id", requirePermission("stores.manage"), async (req, res) => {
  const p = storeSchema.partial().extend({ active: z.boolean().optional() }).safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message ?? "Invalid input" });
  const { businessId } = req.user!;
  const s = await prisma.store.findFirst({ where: { id: req.params.id, businessId } });
  if (!s) return res.status(404).json({ error: "Store not found" });
  const d = p.data;

  if (d.managerId !== undefined && !(await validManager(businessId, d.managerId))) return res.status(400).json({ error: "Invalid manager" });
  if (d.name && d.name.toLowerCase() !== s.name.toLowerCase()) {
    const dup = await prisma.store.findFirst({ where: { businessId, name: { equals: d.name, mode: "insensitive" }, NOT: { id: s.id } } });
    if (dup) return res.status(409).json({ error: "You already have a store with that name" });
  }
  if (d.active === false && s.active) {
    if (s.isMain) return res.status(400).json({ error: "The main store can't be deactivated" });
    const staff = await prisma.user.count({ where: { storeId: s.id, businessId, status: "ACTIVE" } });
    if (staff > 0) return res.status(400).json({ error: `Move the ${staff} active employee${staff > 1 ? "s" : ""} to another store first` });
  }

  if (d.active === true && !s.active) {
    const limitMsg = await storeLimitMessage(businessId);
    if (limitMsg) return res.status(403).json({ error: limitMsg });
  }

  const updated = await prisma.store.update({
    where: { id: s.id },
    data: {
      ...(d.name !== undefined && { name: d.name }),
      ...(d.location !== undefined && { location: d.location || null }),
      ...(d.managerId !== undefined && { managerId: d.managerId || null }),
      ...(d.active !== undefined && { active: d.active }),
    },
  });
  await prisma.auditLog.create({ data: { businessId, userId: req.user!.id, action: "store.update", entity: "Store", entityId: s.id, meta: d as any } });
  res.json(updated);
});
