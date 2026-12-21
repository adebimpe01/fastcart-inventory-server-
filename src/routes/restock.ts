import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { resolveStore } from "../lib/store";
import { requireAuth } from "../middleware/auth";
import { requirePermission } from "../middleware/permission";
import { requireAnyPermission } from "../middleware/anyPermission";
import { syncProductStockLevel } from "../services/fefo";

export const suppliersRouter = Router();
export const purchaseOrdersRouter = Router();
suppliersRouter.use(requireAuth);
purchaseOrdersRouter.use(requireAuth);

const canRestock = requireAnyPermission("suppliers.manage", "purchaseOrders.create");

// ---------------- Suppliers ----------------
const supplierSchema = z.object({
  name: z.string().trim().min(1, "Supplier name is required"),
  phone: z.string().trim().optional().nullable(),
  email: z.string().trim().email("Enter a valid email").optional().nullable().or(z.literal("")),
  address: z.string().trim().optional().nullable(),
});

suppliersRouter.get("/", canRestock, async (req, res) => {
  const rows = await prisma.supplier.findMany({
    where: { businessId: req.user!.businessId }, orderBy: { name: "asc" },
    include: { _count: { select: { orders: true } } },
  });
  res.json(rows.map((s) => ({
    id: s.id, name: s.name, phone: s.phone, email: s.email, address: s.address, orderCount: s._count.orders,
  })));
});

suppliersRouter.post("/", canRestock, async (req, res) => {
  const p = supplierSchema.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message ?? "Invalid input" });
  const s = await prisma.supplier.create({
    data: { businessId: req.user!.businessId, name: p.data.name, phone: p.data.phone || null, email: p.data.email || null, address: p.data.address || null },
  });
  res.status(201).json({ ...s, orderCount: 0 });
});

suppliersRouter.patch("/:id", requirePermission("suppliers.manage"), async (req, res) => {
  const p = supplierSchema.partial().safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message ?? "Invalid input" });
  const s = await prisma.supplier.findFirst({ where: { id: req.params.id, businessId: req.user!.businessId } });
  if (!s) return res.status(404).json({ error: "Supplier not found" });
  const d = p.data;
  const updated = await prisma.supplier.update({
    where: { id: s.id },
    data: {
      ...(d.name !== undefined && { name: d.name }),
      ...(d.phone !== undefined && { phone: d.phone || null }),
      ...(d.email !== undefined && { email: d.email || null }),
      ...(d.address !== undefined && { address: d.address || null }),
    },
  });
  res.json(updated);
});

suppliersRouter.delete("/:id", requirePermission("suppliers.manage"), async (req, res) => {
  const s = await prisma.supplier.findFirst({ where: { id: req.params.id, businessId: req.user!.businessId } });
  if (!s) return res.status(404).json({ error: "Supplier not found" });
  const used = await prisma.purchaseOrder.count({ where: { supplierId: s.id } });
  if (used > 0) return res.status(400).json({ error: "This supplier has purchase orders, so it can't be deleted" });
  await prisma.supplier.delete({ where: { id: s.id } });
  res.json({ message: "Supplier deleted" });
});

// ---------------- Purchase orders ----------------
purchaseOrdersRouter.get("/stats", canRestock, async (req, res) => {
  const { businessId } = req.user!;
  const start = new Date(); start.setDate(1); start.setHours(0, 0, 0, 0);
  const [pending, month, suppliers] = await Promise.all([
    prisma.purchaseOrder.count({ where: { businessId, status: "PENDING" } }),
    prisma.purchaseOrder.aggregate({ where: { businessId, status: { not: "CANCELLED" }, createdAt: { gte: start } }, _sum: { total: true } }),
    prisma.supplier.count({ where: { businessId } }),
  ]);
  res.json({ pending, monthTotal: Number(month._sum.total ?? 0), suppliers });
});

purchaseOrdersRouter.get("/", canRestock, async (req, res) => {
  const { status, page = "1", pageSize = "10" } = req.query as Record<string, string>;
  const where = { businessId: req.user!.businessId, ...(status && { status: status as any }) };
  const take = Math.min(Math.max(Number(pageSize) || 10, 1), 100);
  const pg = Math.max(Number(page) || 1, 1);
  const [total, rows] = await Promise.all([
    prisma.purchaseOrder.count({ where }),
    prisma.purchaseOrder.findMany({
      where, take, skip: (pg - 1) * take, orderBy: { createdAt: "desc" },
      include: { supplier: { select: { name: true } }, _count: { select: { items: true } } },
    }),
  ]);
  res.json({
    total, page: pg, pageSize: take,
    items: rows.map((o) => ({
      id: o.id, number: o.number, supplier: o.supplier.name, status: o.status, total: Number(o.total),
      itemCount: o._count.items, createdAt: o.createdAt, expectedAt: o.expectedAt,
    })),
  });
});

purchaseOrdersRouter.get("/:id", canRestock, async (req, res) => {
  const o = await prisma.purchaseOrder.findFirst({
    where: { id: req.params.id, businessId: req.user!.businessId },
    include: {
      supplier: true, store: { select: { name: true } },
      items: { include: { product: { select: { name: true } } } },
    },
  });
  if (!o) return res.status(404).json({ error: "Order not found" });
  res.json({
    id: o.id, number: o.number, status: o.status, total: Number(o.total), notes: o.notes,
    createdAt: o.createdAt, expectedAt: o.expectedAt, store: o.store.name,
    supplier: { id: o.supplier.id, name: o.supplier.name, phone: o.supplier.phone, email: o.supplier.email },
    items: o.items.map((i) => ({ id: i.id, productId: i.productId, name: i.product.name, quantity: i.quantity, unitCost: Number(i.unitCost) })),
  });
});

purchaseOrdersRouter.post("/", requirePermission("purchaseOrders.create"), async (req, res) => {
  const p = z.object({
    supplierId: z.string().min(1, "Choose a supplier"),
    expectedAt: z.string().optional().nullable(),
    notes: z.string().trim().max(500).optional().nullable(),
    items: z.array(z.object({
      productId: z.string(), quantity: z.number().int().min(1, "Quantity must be at least 1"), unitCost: z.number().min(0),
    })).min(1, "Add at least one product"),
  }).safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message ?? "Invalid input" });

  const { businessId } = req.user!;
  const d = p.data;
  const supplier = await prisma.supplier.findFirst({ where: { id: d.supplierId, businessId } });
  if (!supplier) return res.status(400).json({ error: "Invalid supplier" });

  const ids = [...new Set(d.items.map((i) => i.productId))];
  const found = await prisma.product.count({ where: { id: { in: ids }, businessId, active: true } });
  if (found !== ids.length) return res.status(400).json({ error: "One or more products are invalid" });

  const storeId = await resolveStore(req);
  const total = d.items.reduce((s, i) => s + i.quantity * i.unitCost, 0);
  const count = await prisma.purchaseOrder.count({ where: { businessId } });

  const po = await prisma.purchaseOrder.create({
    data: {
      businessId, storeId, supplierId: supplier.id, number: `PO-${String(count + 1).padStart(5, "0")}`,
      expectedAt: d.expectedAt ? new Date(d.expectedAt) : null, notes: d.notes || null, total,
      items: { create: d.items.map((i) => ({ productId: i.productId, quantity: i.quantity, unitCost: i.unitCost })) },
    },
  });
  await prisma.auditLog.create({ data: { businessId, userId: req.user!.id, action: "purchaseOrder.create", entity: "PurchaseOrder", entityId: po.id } });
  res.status(201).json({ id: po.id, number: po.number, total: Number(po.total), status: po.status });
});

// Mark delivered (creates ProductBatch records + updates StockLevel) or cancelled.
const deliverBatchSchema = z.object({
  itemId: z.string().optional(),
  productId: z.string(),
  batchNumber: z.string().trim().max(64).optional(),
  expiryDate: z.string().optional().nullable(),
});

purchaseOrdersRouter.patch("/:id/status", requirePermission("inventory.receive"), async (req, res) => {
  const p = z.object({
    status: z.enum(["DELIVERED", "CANCELLED"]),
    batches: z.array(deliverBatchSchema).optional(),
  }).safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message ?? "Invalid status" });
  const { businessId } = req.user!;
  const po = await prisma.purchaseOrder.findFirst({ where: { id: req.params.id, businessId }, include: { items: true } });
  if (!po) return res.status(404).json({ error: "Order not found" });
  if (po.status !== "PENDING") return res.status(400).json({ error: "Only pending orders can be changed" });

  const batchInputMap = new Map(
    (p.data.batches ?? []).map((b) => [b.itemId ?? b.productId, b])
  );

  // Validate expiry dates before transaction
  for (const b of p.data.batches ?? []) {
    if (b.expiryDate) {
      const d = new Date(b.expiryDate);
      if (Number.isNaN(d.getTime())) {
        return res.status(400).json({ error: "Invalid expiry date provided" });
      }
    }
  }

  await prisma.$transaction(async (tx) => {
    await tx.purchaseOrder.update({ where: { id: po.id }, data: { status: p.data.status } });
    if (p.data.status === "DELIVERED") {
      for (let idx = 0; idx < po.items.length; idx++) {
        const i = po.items[idx];
        const info = batchInputMap.get(i.id) ?? batchInputMap.get(i.productId);
        const batchNumber = info?.batchNumber?.trim() || `${po.number}-${idx + 1}`;
        const expiryDate = info?.expiryDate ? new Date(info.expiryDate) : null;

        await tx.productBatch.create({
          data: {
            businessId,
            storeId: po.storeId,
            productId: i.productId,
            batchNumber,
            expiryDate,
            quantityReceived: i.quantity,
            remainingQuantity: i.quantity,
            costPrice: i.unitCost,
          },
        });
        await syncProductStockLevel(tx, po.storeId, i.productId);
      }
    }
    await tx.auditLog.create({
      data: { businessId, userId: req.user!.id, action: `purchaseOrder.${p.data.status.toLowerCase()}`, entity: "PurchaseOrder", entityId: po.id },
    });
  });

  res.json({ message: p.data.status === "DELIVERED" ? "Order received into batches and stock updated" : "Order cancelled" });
});
