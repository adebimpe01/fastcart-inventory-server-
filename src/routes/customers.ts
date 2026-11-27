import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { requireAuth } from "../middleware/auth";
import { requirePermission } from "../middleware/permission";

export const customersRouter = Router();
customersRouter.use(requireAuth);

const DAY = 86_400_000;
const schema = z.object({
  fullName: z.string().trim().min(1, "Name is required"),
  phone: z.string().trim().optional().nullable(),
  email: z.string().trim().email("Enter a valid email").optional().nullable().or(z.literal("")),
});

customersRouter.get("/stats", requirePermission("customers.view"), async (req, res) => {
  const { businessId } = req.user!;
  const monthStart = new Date(); monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);
  const [total, newThisMonth, active] = await Promise.all([
    prisma.customer.count({ where: { businessId } }),
    prisma.customer.count({ where: { businessId, createdAt: { gte: monthStart } } }),
    prisma.sale.groupBy({ by: ["customerId"], where: { businessId, customerId: { not: null }, createdAt: { gte: new Date(Date.now() - 90 * DAY) } } }),
  ]);
  res.json({ total, active: active.length, newThisMonth });
});

customersRouter.get("/", requirePermission("customers.view"), async (req, res) => {
  const { businessId } = req.user!;
  const { search = "", page = "1", pageSize = "10" } = req.query as Record<string, string>;
  const where = {
    businessId,
    ...(search && { OR: [
      { fullName: { contains: search, mode: "insensitive" as const } },
      { email: { contains: search, mode: "insensitive" as const } },
      { phone: { contains: search } },
    ] }),
  };
  const take = Math.min(Math.max(Number(pageSize) || 10, 1), 100);
  const pg = Math.max(Number(page) || 1, 1);
  const [total, rows] = await Promise.all([
    prisma.customer.count({ where }),
    prisma.customer.findMany({ where, take, skip: (pg - 1) * take, orderBy: { createdAt: "desc" } }),
  ]);
  const agg = await prisma.sale.groupBy({
    by: ["customerId"], where: { businessId, customerId: { in: rows.map((r) => r.id) } },
    _sum: { total: true }, _max: { createdAt: true }, _count: { _all: true },
  });
  const byId = new Map(agg.map((a) => [a.customerId, a]));
  res.json({
    total, page: pg, pageSize: take,
    items: rows.map((c) => {
      const a = byId.get(c.id);
      const last = a?._max.createdAt ?? null;
      const status = !a ? "new" : last && Date.now() - last.getTime() <= 90 * DAY ? "active" : "inactive";
      return { id: c.id, fullName: c.fullName, phone: c.phone, email: c.email, createdAt: c.createdAt,
        totalSpent: Number(a?._sum.total ?? 0), orderCount: a?._count._all ?? 0, lastPurchase: last, status };
    }),
  });
});

customersRouter.get("/:id", requirePermission("customers.view"), async (req, res) => {
  const { businessId } = req.user!;
  const c = await prisma.customer.findFirst({ where: { id: req.params.id, businessId } });
  if (!c) return res.status(404).json({ error: "Customer not found" });
  const [sales, agg] = await Promise.all([
    prisma.sale.findMany({
      where: { customerId: c.id, businessId }, orderBy: { createdAt: "desc" }, take: 20,
      include: { store: { select: { name: true } }, cashier: { select: { fullName: true } }, _count: { select: { items: true } } },
    }),
    prisma.sale.aggregate({ where: { customerId: c.id, businessId }, _sum: { total: true }, _count: { _all: true } }),
  ]);
  res.json({
    id: c.id, fullName: c.fullName, phone: c.phone, email: c.email, createdAt: c.createdAt,
    totalSpent: Number(agg._sum.total ?? 0), orderCount: agg._count._all,
    sales: sales.map((s) => ({ id: s.id, total: Number(s.total), discount: Number(s.discount), createdAt: s.createdAt,
      store: s.store.name, cashier: s.cashier.fullName, itemCount: s._count.items })),
  });
});

customersRouter.post("/", requirePermission("customers.register"), async (req, res) => {
  const p = schema.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message ?? "Invalid input" });
  const { businessId } = req.user!;
  if (p.data.phone && await prisma.customer.findFirst({ where: { businessId, phone: p.data.phone } }))
    return res.status(409).json({ error: "A customer with this phone number already exists" });
  const c = await prisma.customer.create({ data: { businessId, fullName: p.data.fullName, phone: p.data.phone || null, email: p.data.email || null } });
  res.status(201).json(c);
});

customersRouter.patch("/:id", requirePermission("customers.register"), async (req, res) => {
  const p = schema.partial().safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message ?? "Invalid input" });
  const { businessId } = req.user!;
  const c = await prisma.customer.findFirst({ where: { id: req.params.id, businessId } });
  if (!c) return res.status(404).json({ error: "Customer not found" });
  if (p.data.phone && await prisma.customer.findFirst({ where: { businessId, phone: p.data.phone, NOT: { id: c.id } } }))
    return res.status(409).json({ error: "A customer with this phone number already exists" });
  const d = p.data;
  const u = await prisma.customer.update({
    where: { id: c.id },
    data: {
      ...(d.fullName !== undefined && { fullName: d.fullName }),
      ...(d.phone !== undefined && { phone: d.phone || null }),
      ...(d.email !== undefined && { email: d.email || null }),
    },
  });
  res.json(u);
});

// Past sales are kept, just detached from the deleted customer.
customersRouter.delete("/:id", requirePermission("customers.delete"), async (req, res) => {
  const { businessId } = req.user!;
  const c = await prisma.customer.findFirst({ where: { id: req.params.id, businessId } });
  if (!c) return res.status(404).json({ error: "Customer not found" });
  await prisma.$transaction([
    prisma.sale.updateMany({ where: { customerId: c.id, businessId }, data: { customerId: null } }),
    prisma.customer.delete({ where: { id: c.id } }),
  ]);
  res.json({ message: "Customer deleted" });
});
