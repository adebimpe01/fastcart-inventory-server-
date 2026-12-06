import { Router } from "express";
import { prisma } from "../lib/prisma";
import { resolveStore } from "../lib/store";
import { requireAuth } from "../middleware/auth";
import { DAY, dayKey, round2, startOfDay } from "../lib/time";

export const dashboardRouter = Router();
dashboardRouter.use(requireAuth);

const VERBS: Record<string, string> = {
  "product.create": "added a product", "product.delete": "deleted a product", "stock.adjust": "adjusted stock",
  "purchaseOrder.create": "created a purchase order", "purchaseOrder.delivered": "received a purchase order",
  "purchaseOrder.cancelled": "cancelled a purchase order", "employee.update": "updated an employee",
  "store.create": "added a store", "store.update": "updated a store", "settings.business": "updated the business profile",
  "subscription.change": "changed the subscription plan",
};
const naira = (n: number) => "₦" + n.toLocaleString("en-NG");

dashboardRouter.get("/", async (req, res) => {
  const u = req.user!;
  const { businessId } = u;
  const has = (p: string) => u.role === "OWNER" || u.permissions.includes(p);

  // "Get started" checklist: for the owner / people who manage settings (shown until every step is done).
  let setup: null | { products: boolean; suppliers: boolean; team: boolean; sale: boolean } = null;
  if (has("settings.manage")) {
    const [products, suppliers, users, sales] = await Promise.all([
      prisma.product.count({ where: { businessId, active: true } }), prisma.supplier.count({ where: { businessId } }),
      prisma.user.count({ where: { businessId } }), prisma.sale.count({ where: { businessId } }),
    ]);
    setup = { products: products > 0, suppliers: suppliers > 0, team: users > 1, sale: sales > 0 };
  }

  // People without dashboard.view only get the welcome + quick actions.
  if (!has("dashboard.view")) return res.json({ restricted: true, setup });

  const days = req.query.range === "30d" ? 30 : 7;
  const today = startOfDay(new Date());
  const from = new Date(today.getTime() - (days - 1) * DAY);
  const prevFrom = new Date(from.getTime() - days * DAY);
  const storeId = await resolveStore(req);

  const [sales, prev, products, customers, recentSales, logs, stores, allTime] = await Promise.all([
    prisma.sale.findMany({ where: { businessId, status: "COMPLETED", createdAt: { gte: from } }, select: { createdAt: true, total: true, items: { select: { quantity: true, product: { select: { id: true, name: true } } } } } }),
    prisma.sale.aggregate({ where: { businessId, status: "COMPLETED", createdAt: { gte: prevFrom, lt: from } }, _sum: { total: true } }),
    prisma.product.findMany({ where: { businessId, active: true }, include: { stock: { where: { storeId } } } }),
    prisma.customer.count({ where: { businessId } }),
    prisma.sale.findMany({ where: { businessId, status: "COMPLETED" }, orderBy: { createdAt: "desc" }, take: 8, select: { id: true, total: true, createdAt: true, cashier: { select: { fullName: true } } } }),
    prisma.auditLog.findMany({ where: { businessId, action: { in: Object.keys(VERBS) } }, orderBy: { createdAt: "desc" }, take: 8 }),
    prisma.store.count({ where: { businessId, active: true } }),
    prisma.sale.aggregate({ where: { businessId, status: "COMPLETED" }, _sum: { total: true } }),
  ]);

  // Sales chart + top products
  const daily = new Map<string, number>();
  for (let t = from.getTime(); t <= today.getTime(); t += DAY) daily.set(dayKey(new Date(t)), 0);
  const top = new Map<string, { id: string; name: string; qty: number }>();
  let revenue = 0;
  for (const s of sales) {
    revenue += Number(s.total);
    daily.set(dayKey(s.createdAt), (daily.get(dayKey(s.createdAt)) ?? 0) + Number(s.total));
    for (const i of s.items) { const t = top.get(i.product.id) ?? { id: i.product.id, name: i.product.name, qty: 0 }; t.qty += i.quantity; top.set(i.product.id, t); }
  }
  const prevRevenue = Number(prev._sum.total ?? 0);
  const topList = [...top.values()].sort((a, b) => b.qty - a.qty).slice(0, 3);

  // Stock alerts for the user's store
  const withQty = products.map((p) => ({ id: p.id, name: p.name, quantity: p.stock[0]?.quantity ?? 0, reorder: p.reorderLevel }));
  const alertsAll = withQty.filter((p) => p.quantity <= p.reorder).sort((a, b) => a.quantity - b.quantity);

  // Recent activity = latest sales + latest staff actions, merged
  const names = new Map((await prisma.user.findMany({ where: { id: { in: logs.map((l) => l.userId).filter(Boolean) as string[] } }, select: { id: true, fullName: true } })).map((x) => [x.id, x.fullName]));
  const activities = [
    ...recentSales.map((s) => ({ id: "s" + s.id, text: `New sale of ${naira(Number(s.total))} by ${s.cashier.fullName}`, at: s.createdAt })),
    ...logs.map((l) => ({ id: "l" + l.id, text: `${names.get(l.userId ?? "") ?? "Someone"} ${VERBS[l.action]}`, at: l.createdAt })),
  ].sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, 8);

  res.json({
    restricted: false, range: days === 30 ? "30d" : "7d", setup,
    stats: { revenue: round2(revenue), revenueDelta: prevRevenue > 0 ? Math.round(((revenue - prevRevenue) / prevRevenue) * 1000) / 10 : null, products: products.length, customers, lowStock: alertsAll.length },
    daily: [...daily.entries()].map(([date, amount]) => ({ date, amount: round2(amount) })),
    alerts: alertsAll.slice(0, 5).map((p) => ({ id: p.id, name: p.name, quantity: p.quantity, status: p.quantity <= 0 ? "out" : "low" })),
    activities,
    topProducts: topList.map((t) => ({ ...t, pct: Math.round((t.qty / (topList[0]?.qty || 1)) * 100) })),
    storeSummary: { stores, revenue: round2(Number(allTime._sum.total ?? 0)) },
  });
});
