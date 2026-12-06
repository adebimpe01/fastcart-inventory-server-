import { Router } from "express";
import { prisma } from "../lib/prisma";
import { resolveStore } from "../lib/store";
import { requireAuth } from "../middleware/auth";
import { DAY, startOfDay } from "../lib/time";

export const notificationsRouter = Router();
notificationsRouter.use(requireAuth);

export interface AppNotification {
  id: string;
  type: "out_of_stock" | "low_stock" | "expiring" | "expired" | "pending_po";
  title: string;
  detail: string;
  href: string;
  severity: "red" | "amber" | "blue";
}

notificationsRouter.get("/", async (req, res) => {
  const u = req.user!;
  const has = (p: string) => u.role === "OWNER" || u.permissions.includes(p);
  const items: AppNotification[] = [];

  if (has("inventory.view")) {
    const storeId = await resolveStore(req);
    const today = startOfDay(new Date());
    const products = await prisma.product.findMany({
      where: { businessId: u.businessId, active: true },
      include: { stock: { where: { storeId } } },
    });

    for (const p of products) {
      const qty = p.stock[0]?.quantity ?? 0;
      if (qty <= 0) {
        items.push({
          id: `oos-${p.id}`,
          type: "out_of_stock",
          title: `${p.name} is out of stock`,
          detail: "Restock this item to keep selling at the till.",
          href: `/inventory?search=${encodeURIComponent(p.name)}`,
          severity: "red",
        });
      } else if (qty <= p.reorderLevel) {
        items.push({
          id: `low-${p.id}`,
          type: "low_stock",
          title: `Low stock: ${p.name}`,
          detail: `Only ${qty} left (reorder level ${p.reorderLevel}).`,
          href: `/inventory?search=${encodeURIComponent(p.name)}`,
          severity: "amber",
        });
      }

      if (p.expiryDate && qty > 0) {
        const days = Math.ceil((p.expiryDate.getTime() - today.getTime()) / DAY);
        if (days < 0) {
          items.push({
            id: `exp-${p.id}`,
            type: "expired",
            title: `${p.name} has expired`,
            detail: `Expired ${-days} day${-days === 1 ? "" : "s"} ago.`,
            href: `/inventory?search=${encodeURIComponent(p.name)}`,
            severity: "red",
          });
        } else if (days <= 30) {
          items.push({
            id: `soon-${p.id}`,
            type: "expiring",
            title: `${p.name} expires in ${days}d`,
            detail: `${qty} unit${qty === 1 ? "" : "s"} in stock.`,
            href: `/inventory?search=${encodeURIComponent(p.name)}`,
            severity: days <= 7 ? "red" : "amber",
          });
        }
      }
    }
  }

  if (has("suppliers.manage") || has("purchaseOrders.create")) {
    const pendingPos = await prisma.purchaseOrder.findMany({
      where: { businessId: u.businessId, status: "PENDING" },
      include: { supplier: { select: { name: true } } },
      orderBy: { createdAt: "desc" },
      take: 10,
    });
    for (const po of pendingPos) {
      items.push({
        id: `po-${po.id}`,
        type: "pending_po",
        title: `Pending order ${po.number}`,
        detail: `From ${po.supplier.name} · awaiting delivery.`,
        href: "/restock",
        severity: "blue",
      });
    }
  }

  res.json({ count: items.length, items: items.slice(0, 25) });
});
