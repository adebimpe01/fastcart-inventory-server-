import { Router } from "express";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { resolveStore } from "../lib/store";
import { requireAuth } from "../middleware/auth";
import { requirePermission } from "../middleware/permission";
import { requireAnyPermission } from "../middleware/anyPermission";
import { BatchAllocation, deductFefoInTx, FefoStockError, isBatchExpired, syncProductStockLevel } from "../services/fefo";

export const salesRouter = Router();
salesRouter.use(requireAuth);

const DAY = 86_400_000;
const round2 = (n: number) => Math.round(n * 100) / 100;
class SaleError extends Error { }

const startOfToday = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; };

// ---------- Products the till can sell (with live stock for the user's store) ----------
salesRouter.get("/products", requirePermission("sales.create"), async (req, res) => {
  const { search = "", categoryId } = req.query as Record<string, string>;
  const storeId = await resolveStore(req);
  const today = startOfToday();
  const rows = await prisma.product.findMany({
    where: {
      businessId: req.user!.businessId,
      active: true,
      ...(categoryId && { categoryId }),
      ...(search && {
        OR: [
          { barcode: search },
          { name: { contains: search, mode: "insensitive" as const } },
          { sku: { contains: search, mode: "insensitive" as const } },
        ],
      }),
    },
    include: {
      category: true,
      stock: { where: { storeId } },
      batches: {
        where: { storeId, remainingQuantity: { gt: 0 } },
        orderBy: [{ expiryDate: "asc" }, { receivedAt: "asc" }, { createdAt: "asc" }],
      },
    },
    orderBy: { name: "asc" }, take: 60,
  });
  res.json(rows.map((p) => {
    const sellableBatches = p.batches.filter((b) => !isBatchExpired(b.expiryDate, today));
    const sellableQty = p.batches.length > 0
      ? sellableBatches.reduce((sum, b) => sum + b.remainingQuantity, 0)
      : (p.stock[0]?.quantity ?? 0);
    const expiredQty = p.batches
      .filter((b) => isBatchExpired(b.expiryDate, today))
      .reduce((sum, b) => sum + b.remainingQuantity, 0);

    const earliestSellable = sellableBatches.find((b) => b.expiryDate != null)?.expiryDate ?? null;
    const earliestAny = p.batches.find((b) => b.expiryDate != null)?.expiryDate ?? p.expiryDate;
    const effectiveExp = earliestSellable ?? earliestAny;
    const days = effectiveExp ? Math.ceil((effectiveExp.getTime() - today.getTime()) / DAY) : null;
    const hasExpiredOnly = sellableQty === 0 && expiredQty > 0;

    return {
      id: p.id, name: p.name, price: Number(p.price), barcode: p.barcode,
      quantity: sellableQty, expiredQuantity: expiredQty,
      category: p.category?.name ?? null, daysToExpiry: days,
      expiry: hasExpiredOnly ? "expired" : days === null ? "none" : days < 0 ? "expired" : days <= 7 ? "critical" : days <= 30 ? "warning" : "ok",
    };
  }));
});

// ---------- Receipt shape shared by create / reprint ----------
const receiptInclude = {
  items: {
    include: {
      product: { select: { name: true } },
      batchAllocations: { include: { batch: { select: { batchNumber: true, expiryDate: true } } } },
    },
  },
  cashier: { select: { fullName: true } },
  store: { select: { name: true, location: true } },
  customer: { select: { fullName: true } },
} satisfies Prisma.SaleInclude;

async function toReceipt(s: Prisma.SaleGetPayload<{ include: typeof receiptInclude }>) {
  const b = await prisma.business.findUnique({ where: { id: s.businessId }, select: { name: true, phone: true, address: true } });
  const total = Number(s.total), discount = Number(s.discount);
  return {
    id: s.id, receiptNo: s.receiptNo, createdAt: s.createdAt, paymentMethod: s.paymentMethod,
    status: s.status, refundedAt: s.refundedAt, refundReason: s.refundReason,
    business: { name: b?.name ?? "", phone: b?.phone ?? null, address: b?.address ?? null },
    store: s.store.name, cashier: s.cashier.fullName, customer: s.customer?.fullName ?? null,
    items: s.items.map((i) => ({
      name: i.product.name,
      quantity: i.quantity,
      unitPrice: Number(i.unitPrice),
      batches: i.batchAllocations.map((a) => ({
        batchNumber: a.batch.batchNumber,
        expiryDate: a.batch.expiryDate,
        quantity: a.quantity,
      })),
    })),
    subtotal: round2(total + discount), discount, total,
  };
}

// ---------- Make a sale ----------
const saleSchema = z.object({
  items: z.array(z.object({ productId: z.string(), quantity: z.number().int().min(1) })).min(1, "Add at least one item"),
  customerId: z.string().optional().nullable(),
  discount: z.number().min(0).default(0),
  paymentMethod: z.enum(["CASH", "TRANSFER", "CARD"]).default("CASH"),
});

salesRouter.post("/", requirePermission("sales.create"), async (req, res) => {
  const p = saleSchema.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message ?? "Invalid sale" });
  const d = p.data;
  const u = req.user!;
  const storeId = await resolveStore(req);

  // Same product scanned twice => one line.
  const wanted = new Map<string, number>();
  d.items.forEach((i) => wanted.set(i.productId, (wanted.get(i.productId) ?? 0) + i.quantity));

  // Prices ALWAYS come from the database, never from the browser.
  const products = await prisma.product.findMany({
    where: { id: { in: [...wanted.keys()] }, businessId: u.businessId, active: true },
  });
  if (products.length !== wanted.size) return res.status(400).json({ error: "One or more products are no longer available" });

  const subtotal = round2(products.reduce((s, pr) => s + Number(pr.price) * wanted.get(pr.id)!, 0));
  const discount = round2(d.discount);
  if (discount > 0 && u.role !== "OWNER" && !u.permissions.includes("sales.discount"))
    return res.status(403).json({ error: "You don't have permission to give discounts" });
  if (discount > subtotal) return res.status(400).json({ error: "Discount can't be more than the total" });

  if (d.customerId && !(await prisma.customer.findFirst({ where: { id: d.customerId, businessId: u.businessId } })))
    return res.status(400).json({ error: "Customer not found" });

  const today = startOfToday();
  try {
    const sale = await prisma.$transaction(async (tx) => {
      const allocMap = new Map<string, BatchAllocation[]>();
      for (const pr of products) {
        const qty = wanted.get(pr.id)!;
        const allocs = await deductFefoInTx(tx, {
          businessId: u.businessId,
          storeId,
          productId: pr.id,
          productName: pr.name,
          quantity: qty,
          today,
        });
        allocMap.set(pr.id, allocs);
      }

      const count = await tx.sale.count({ where: { businessId: u.businessId } });
      return tx.sale.create({
        data: {
          businessId: u.businessId, storeId, cashierId: u.id, customerId: d.customerId || null,
          discount, total: round2(subtotal - discount), paymentMethod: d.paymentMethod,
          receiptNo: `RC-${String(count + 1).padStart(6, "0")}`,
          items: {
            create: products.map((pr) => ({
              productId: pr.id,
              quantity: wanted.get(pr.id)!,
              unitPrice: pr.price,
              batchAllocations: {
                create: (allocMap.get(pr.id) ?? []).map((a) => ({
                  batchId: a.batchId,
                  quantity: a.quantity,
                })),
              },
            })),
          },
        },
        include: receiptInclude,
      });
    }, {
      maxWait: 10000,
      timeout: 15000,
    });
    res.status(201).json(await toReceipt(sale));
  } catch (e) {
    if (e instanceof SaleError || e instanceof FefoStockError) return res.status(400).json({ error: e.message });
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") return res.status(409).json({ error: "Two sales were saved at once. Please try again." });
    throw e;
  }
});

// ---------- History + reprint (cashiers only see their own unless they have sales.viewAll) ----------
const scope = (req: any) => {
  const u = req.user!;
  const all = u.role === "OWNER" || u.permissions.includes("sales.viewAll");
  return { businessId: u.businessId, ...(all ? {} : { cashierId: u.id }) };
};
const canSeeSales = requireAnyPermission("sales.create", "sales.viewAll");

salesRouter.get("/", canSeeSales, async (req, res) => {
  const { page = "1", pageSize = "10" } = req.query as Record<string, string>;
  const where = scope(req);
  const take = Math.min(Math.max(Number(pageSize) || 10, 1), 50);
  const pg = Math.max(Number(page) || 1, 1);
  const [total, rows] = await Promise.all([
    prisma.sale.count({ where }),
    prisma.sale.findMany({
      where, take, skip: (pg - 1) * take, orderBy: { createdAt: "desc" },
      include: { cashier: { select: { fullName: true } }, customer: { select: { fullName: true } }, _count: { select: { items: true } } },
    }),
  ]);
  res.json({
    total, page: pg, pageSize: take,
    items: rows.map((s) => ({
      id: s.id, receiptNo: s.receiptNo, total: Number(s.total), paymentMethod: s.paymentMethod,
      status: s.status, refundedAt: s.refundedAt,
      createdAt: s.createdAt, cashier: s.cashier.fullName, customer: s.customer?.fullName ?? null, itemCount: s._count.items
    })),
  });
});

salesRouter.get("/:id", canSeeSales, async (req, res) => {
  const s = await prisma.sale.findFirst({ where: { id: req.params.id, ...scope(req) }, include: receiptInclude });
  if (!s) return res.status(404).json({ error: "Sale not found" });
  res.json(await toReceipt(s));
});

// ---------- Refund a completed sale & restore stock ----------
salesRouter.post("/:id/refund", requirePermission("sales.refund"), async (req, res) => {
  const parsed = z.object({ reason: z.string().trim().max(240).optional() }).safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: "Invalid refund reason" });

  const u = req.user!;
  const existing = await prisma.sale.findFirst({
    where: { id: req.params.id, businessId: u.businessId },
    include: { items: { include: { batchAllocations: true } } },
  });
  if (!existing) return res.status(404).json({ error: "Sale not found" });
  if (existing.status === "REFUNDED") return res.status(400).json({ error: "This sale has already been refunded" });

  const updated = await prisma.$transaction(async (tx) => {
    for (const item of existing.items) {
      if (item.batchAllocations.length > 0) {
        for (const alloc of item.batchAllocations) {
          await tx.productBatch.update({
            where: { id: alloc.batchId },
            data: { remainingQuantity: { increment: alloc.quantity } },
          });
        }
        await syncProductStockLevel(tx, existing.storeId, item.productId);
      } else {
        // Legacy pre-FEFO sale fallback: restore into StockLevel and a return batch
        await tx.productBatch.create({
          data: {
            businessId: u.businessId,
            storeId: existing.storeId,
            productId: item.productId,
            batchNumber: `RET-${existing.receiptNo ?? existing.id.slice(-6)}`,
            quantityReceived: item.quantity,
            remainingQuantity: item.quantity,
          },
        });
        await syncProductStockLevel(tx, existing.storeId, item.productId);
      }
    }
    const sale = await tx.sale.update({
      where: { id: existing.id },
      data: { status: "REFUNDED", refundedAt: new Date(), refundReason: parsed.data.reason || null },
      include: receiptInclude,
    });
    await tx.auditLog.create({
      data: {
        businessId: u.businessId,
        userId: u.id,
        action: "sale.refund",
        entity: "Sale",
        entityId: existing.id,
        meta: { receiptNo: existing.receiptNo, total: Number(existing.total), reason: parsed.data.reason || null },
      },
    });
    return sale;
  });

  res.json(await toReceipt(updated));
});
