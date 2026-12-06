import { Router } from "express";
import { prisma } from "../lib/prisma";
import { requireAuth } from "../middleware/auth";
import { requirePermission } from "../middleware/permission";

export const reportsRouter = Router();
reportsRouter.use(requireAuth);

const DAY = 86_400_000;
const OFFSET = 60 * 60 * 1000; // Lagos is UTC+1 all year (no daylight saving)
const startOfDay = (d: Date) => new Date(Math.floor((d.getTime() + OFFSET) / DAY) * DAY - OFFSET);
const dayKey = (d: Date) => new Date(d.getTime() + OFFSET).toISOString().slice(0, 10);
const round2 = (n: number) => Math.round(n * 100) / 100;

function rangeFor(range: string) {
  const now = new Date();
  const today = startOfDay(now);
  if (range === "today") return today;
  if (range === "7d") return new Date(today.getTime() - 6 * DAY);
  if (range === "month") { const s = new Date(now.getTime() + OFFSET); return new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth(), 1) - OFFSET); }
  return new Date(today.getTime() - 29 * DAY); // default: last 30 days
}

reportsRouter.get("/summary", requirePermission("reports.view"), async (req, res) => {
  const { businessId } = req.user!;
  const range = String(req.query.range ?? "30d");
  const from = rangeFor(range);
  const to = new Date();

  const sales = await prisma.sale.findMany({
    where: { businessId, status: "COMPLETED", createdAt: { gte: from, lte: to } },
    select: { createdAt: true, total: true, discount: true,
      items: { select: { quantity: true, unitPrice: true, product: { select: { id: true, name: true, costPrice: true, category: { select: { name: true } } } } } } },
  });

  let revenue = 0, discounts = 0, cogs = 0;
  const daily = new Map<string, { revenue: number; orders: number }>();
  for (let t = startOfDay(from).getTime(); t <= to.getTime(); t += DAY) daily.set(dayKey(new Date(t)), { revenue: 0, orders: 0 });
  const prodMap = new Map<string, { id: string; name: string; qty: number; revenue: number }>();
  const catMap = new Map<string, number>();
  const noCost = new Set<string>();

  for (const s of sales) {
    revenue += Number(s.total); discounts += Number(s.discount);
    const d = daily.get(dayKey(s.createdAt)) ?? { revenue: 0, orders: 0 };
    d.revenue += Number(s.total); d.orders += 1; daily.set(dayKey(s.createdAt), d);
    for (const i of s.items) {
      const line = i.quantity * Number(i.unitPrice);
      const cost = i.product.costPrice != null ? Number(i.product.costPrice) : null;
      if (cost == null) noCost.add(i.product.id); else cogs += i.quantity * cost;
      const pm = prodMap.get(i.product.id) ?? { id: i.product.id, name: i.product.name, qty: 0, revenue: 0 };
      pm.qty += i.quantity; pm.revenue += line; prodMap.set(i.product.id, pm);
      const cn = i.product.category?.name ?? "Uncategorised";
      catMap.set(cn, (catMap.get(cn) ?? 0) + line);
    }
  }

  // Inventory snapshot (always "right now", across all stores)
  const products = await prisma.product.findMany({ where: { businessId, active: true }, include: { stock: true } });
  const today = startOfDay(new Date());
  let costValue = 0, retailValue = 0, low = 0, out = 0;
  const expiring: { id: string; name: string; quantity: number; expiryDate: Date; daysToExpiry: number }[] = [];
  for (const p of products) {
    const qty = p.stock.reduce((a, s) => a + s.quantity, 0);
    costValue += qty * Number(p.costPrice ?? 0); retailValue += qty * Number(p.price);
    if (qty <= 0) out++; else if (qty <= p.reorderLevel) low++;
    if (p.expiryDate && qty > 0) {
      const days = Math.ceil((p.expiryDate.getTime() - today.getTime()) / DAY);
      if (days <= 30) expiring.push({ id: p.id, name: p.name, quantity: qty, expiryDate: p.expiryDate, daysToExpiry: days });
    }
  }

  const orders = sales.length;
  const grossProfit = revenue - cogs;
  res.json({
    range, from, to,
    sales: {
      revenue: round2(revenue), orders, avgOrder: orders ? round2(revenue / orders) : 0, discounts: round2(discounts),
      daily: [...daily.entries()].map(([date, v]) => ({ date, revenue: round2(v.revenue), orders: v.orders })),
      byCategory: [...catMap.entries()].map(([name, v]) => ({ name, revenue: round2(v) })).sort((a, b) => b.revenue - a.revenue),
    },
    topProducts: [...prodMap.values()].map((p) => ({ ...p, revenue: round2(p.revenue) })).sort((a, b) => b.revenue - a.revenue).slice(0, 10),
    profit: {
      grossSales: round2(revenue + discounts), discounts: round2(discounts), netRevenue: round2(revenue), cogs: round2(cogs),
      grossProfit: round2(grossProfit), margin: revenue ? round2((grossProfit / revenue) * 100) : 0, productsMissingCost: noCost.size,
    },
    inventory: {
      totalProducts: products.length, costValue: round2(costValue), retailValue: round2(retailValue), low, out,
      expiring: expiring.sort((a, b) => a.daysToExpiry - b.daysToExpiry).slice(0, 15),
    },
  });
});
