import { Router } from "express";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { resolveStore } from "../lib/store";
import { requireAuth } from "../middleware/auth";
import { requirePermission } from "../middleware/permission";
import { requireAnyPermission } from "../middleware/anyPermission";
import { deductFefoInTx, FefoStockError, isBatchExpired, syncProductStockLevel } from "../services/fefo";
import { startOfDay } from "../lib/time";

export const productsRouter = Router();
productsRouter.use(requireAuth);

const DAY = 86_400_000;
type Status = "in" | "low" | "out";
type Expiry = "none" | "ok" | "warning" | "critical" | "expired";

function batchExpiryStatus(expiryDate: Date | null, today: Date): { daysToExpiry: number | null; expiry: Expiry } {
  if (!expiryDate) return { daysToExpiry: null, expiry: "none" };
  const daysToExpiry = Math.ceil((new Date(expiryDate).getTime() - today.getTime()) / DAY);
  const expiry: Expiry = daysToExpiry < 0 ? "expired" : daysToExpiry <= 7 ? "critical" : daysToExpiry <= 30 ? "warning" : "ok";
  return { daysToExpiry, expiry };
}

// Turns a DB product (+ its store batches / stock row) into what the UI needs.
function shape(p: any) {
  const today = startOfDay(new Date());
  const rawBatches: any[] = Array.isArray(p.batches) ? p.batches : [];
  const activeBatches = rawBatches.filter((b) => b.remainingQuantity > 0);

  let sellableQuantity = 0;
  let expiredQuantity = 0;
  let earliestSellableExpiry: Date | null = null;
  let earliestAnyExpiry: Date | null = null;

  for (const b of activeBatches) {
    const exp = b.expiryDate ? new Date(b.expiryDate) : null;
    if (exp && (!earliestAnyExpiry || exp < earliestAnyExpiry)) earliestAnyExpiry = exp;
    if (isBatchExpired(exp, today)) {
      expiredQuantity += b.remainingQuantity;
    } else {
      sellableQuantity += b.remainingQuantity;
      if (exp && (!earliestSellableExpiry || exp < earliestSellableExpiry)) earliestSellableExpiry = exp;
    }
  }

  const quantity: number = rawBatches.length > 0 ? sellableQuantity + expiredQuantity : (p.stock?.[0]?.quantity ?? 0);
  if (rawBatches.length === 0) {
    if (p.expiryDate && isBatchExpired(p.expiryDate, today)) {
      expiredQuantity = quantity;
    } else {
      sellableQuantity = quantity;
    }
  }

  const status: Status = sellableQuantity <= 0 ? "out" : sellableQuantity <= p.reorderLevel ? "low" : "in";
  const effectiveExpiry = earliestSellableExpiry ?? earliestAnyExpiry ?? (p.expiryDate ? new Date(p.expiryDate) : null);
  const { daysToExpiry, expiry } = batchExpiryStatus(effectiveExpiry, today);

  const batches = rawBatches.map((b) => {
    const exp = b.expiryDate ? new Date(b.expiryDate) : null;
    const meta = batchExpiryStatus(exp, today);
    const expired = isBatchExpired(exp, today);
    return {
      id: b.id,
      batchNumber: b.batchNumber,
      expiryDate: b.expiryDate,
      quantityReceived: b.quantityReceived,
      remainingQuantity: b.remainingQuantity,
      costPrice: b.costPrice != null ? Number(b.costPrice) : null,
      receivedAt: b.receivedAt,
      daysToExpiry: meta.daysToExpiry,
      expiry: meta.expiry,
      sellable: b.remainingQuantity > 0 && !expired,
    };
  });

  return {
    id: p.id, name: p.name, sku: p.sku, barcode: p.barcode,
    price: Number(p.price), costPrice: p.costPrice != null ? Number(p.costPrice) : null,
    reorderLevel: p.reorderLevel, expiryDate: effectiveExpiry ?? p.expiryDate,
    category: p.category ? { id: p.category.id, name: p.category.name } : null,
    quantity, sellableQuantity, expiredQuantity, status, daysToExpiry, expiry,
    batches,
  };
}

const include = (storeId: string) => ({
  category: true,
  stock: { where: { storeId } },
  batches: {
    where: { storeId },
    orderBy: [{ expiryDate: "asc" as const }, { receivedAt: "asc" as const }, { createdAt: "asc" as const }],
  },
});

async function loadOne(id: string, businessId: string, storeId: string) {
  const p = await prisma.product.findFirst({ where: { id, businessId, active: true }, include: include(storeId) });
  return p ? shape(p) : null;
}

async function validCategory(businessId: string, categoryId?: string | null) {
  if (!categoryId) return true;
  return !!(await prisma.category.findFirst({ where: { id: categoryId, businessId } }));
}

const base = z.object({
  name: z.string().trim().min(1, "Name is required"),
  sku: z.string().trim().optional().nullable(),
  barcode: z.string().trim().optional().nullable(),
  price: z.number().min(0),
  costPrice: z.number().min(0).optional().nullable(),
  reorderLevel: z.number().int().min(0).default(10),
  expiryDate: z.string().optional().nullable(),
  categoryId: z.string().optional().nullable(),
});
const createSchema = base.extend({
  initialStock: z.number().int().min(0).default(0),
  batchNumber: z.string().trim().max(64).optional().nullable(),
});
const updateSchema = base.partial();

function toData(d: z.infer<typeof updateSchema>) {
  return {
    ...(d.name !== undefined && { name: d.name }),
    ...(d.sku !== undefined && { sku: d.sku || null }),
    ...(d.barcode !== undefined && { barcode: d.barcode || null }),
    ...(d.price !== undefined && { price: d.price }),
    ...(d.costPrice !== undefined && { costPrice: d.costPrice }),
    ...(d.reorderLevel !== undefined && { reorderLevel: d.reorderLevel }),
    ...(d.expiryDate !== undefined && { expiryDate: d.expiryDate ? new Date(d.expiryDate) : null }),
    ...(d.categoryId !== undefined && { categoryId: d.categoryId || null }),
  };
}

const duplicate = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";

// ---- Summary cards ----
productsRouter.get("/stats", requirePermission("inventory.view"), async (req, res) => {
  const storeId = await resolveStore(req);
  const all = (await prisma.product.findMany({
    where: { businessId: req.user!.businessId, active: true }, include: include(storeId),
  })).map(shape);
  res.json({
    total: all.length,
    inStock: all.filter((p) => p.status === "in").length,
    low: all.filter((p) => p.status === "low").length,
    out: all.filter((p) => p.status === "out").length,
    expiring: all.filter((p) => ["warning", "critical", "expired"].includes(p.expiry)).length,
  });
});

// ---- List: search + category + status filters + pagination ----
// status: in | low | out | restock (low or out) | soon (expiring within 30 days, or expired)
productsRouter.get("/", requirePermission("inventory.view"), async (req, res) => {
  const { search = "", categoryId, status, page = "1", pageSize = "10" } = req.query as Record<string, string>;
  const storeId = await resolveStore(req);

  const products = await prisma.product.findMany({
    where: {
      businessId: req.user!.businessId, active: true,
      ...(categoryId && { categoryId }),
      ...(search && { OR: [
        { name: { contains: search, mode: "insensitive" as const } },
        { sku: { contains: search, mode: "insensitive" as const } },
        { barcode: { contains: search } }, // a USB barcode scanner "types" into the search box
      ] }),
    },
    include: include(storeId), orderBy: { name: "asc" },
  });

  let rows = products.map(shape);
  if (status === "restock") rows = rows.filter((r) => r.status !== "in");
  else if (status === "soon") rows = rows.filter((r) => ["warning", "critical", "expired"].includes(r.expiry));
  else if (status === "in" || status === "low" || status === "out") rows = rows.filter((r) => r.status === status);

  const take = Math.min(Math.max(Number(pageSize) || 10, 1), 200);
  const pg = Math.max(Number(page) || 1, 1);
  res.json({ total: rows.length, page: pg, pageSize: take, items: rows.slice((pg - 1) * take, pg * take) });
});

const bulkItemSchema = z.object({
  name: z.string().trim().min(1, "Name is required"),
  category: z.string().trim().optional().nullable(),
  sku: z.string().trim().optional().nullable(),
  barcode: z.string().trim().optional().nullable(),
  price: z.number().min(0),
  costPrice: z.number().min(0).optional().nullable(),
  reorderLevel: z.number().int().min(0).default(10),
  expiryDate: z.string().optional().nullable(),
  initialStock: z.number().int().min(0).default(0),
});

// ---- Bulk import products (CSV / starter catalog) ----
productsRouter.post("/bulk", requirePermission("inventory.update"), async (req, res) => {
  const parsed = z.object({ items: z.array(bulkItemSchema).min(1).max(200) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid product list" });

  const { businessId } = req.user!;
  const storeId = await resolveStore(req);
  const existingCats = await prisma.category.findMany({ where: { businessId } });
  const catMap = new Map(existingCats.map((c) => [c.name.toLowerCase(), c.id]));

  let created = 0;
  let skipped = 0;

  for (const item of parsed.data.items) {
    let categoryId: string | null = null;
    if (item.category) {
      const key = item.category.toLowerCase();
      if (catMap.has(key)) {
        categoryId = catMap.get(key)!;
      } else {
        const cat = await prisma.category.create({ data: { businessId, name: item.category } });
        catMap.set(key, cat.id);
        categoryId = cat.id;
      }
    }

    try {
      await prisma.product.create({
        data: {
          businessId,
          categoryId,
          name: item.name,
          sku: item.sku || null,
          barcode: item.barcode || null,
          price: item.price,
          costPrice: item.costPrice ?? null,
          reorderLevel: item.reorderLevel,
          expiryDate: item.expiryDate ? new Date(item.expiryDate) : null,
          stock: { create: { storeId, quantity: item.initialStock } },
          ...(item.initialStock > 0 && {
            batches: {
              create: {
                businessId,
                storeId,
                batchNumber: "INIT-001",
                expiryDate: item.expiryDate ? new Date(item.expiryDate) : null,
                quantityReceived: item.initialStock,
                remainingQuantity: item.initialStock,
                costPrice: item.costPrice ?? null,
              },
            },
          }),
        },
      });
      created++;
    } catch (e) {
      if (duplicate(e)) {
        skipped++;
        continue;
      }
      throw e;
    }
  }

  await prisma.auditLog.create({
    data: { businessId, userId: req.user!.id, action: "product.bulkImport", entity: "Product", meta: { created, skipped } },
  });

  res.status(201).json({ created, skipped });
});

productsRouter.get("/:id", requirePermission("inventory.view"), async (req, res) => {
  const p = await loadOne(req.params.id, req.user!.businessId, await resolveStore(req));
  if (!p) return res.status(404).json({ error: "Product not found" });
  res.json(p);
});

productsRouter.post("/", requirePermission("inventory.update"), async (req, res) => {
  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid input" });
  const d = parsed.data;
  const { businessId } = req.user!;
  if (!(await validCategory(businessId, d.categoryId))) return res.status(400).json({ error: "Invalid category" });
  const storeId = await resolveStore(req);

  try {
    const created = await prisma.product.create({
      data: {
        ...toData(d),
        businessId,
        name: d.name,
        price: d.price,
        stock: { create: { storeId, quantity: d.initialStock } },
        ...(d.initialStock > 0 && {
          batches: {
            create: {
              businessId,
              storeId,
              batchNumber: d.batchNumber || "BATCH-001",
              expiryDate: d.expiryDate ? new Date(d.expiryDate) : null,
              quantityReceived: d.initialStock,
              remainingQuantity: d.initialStock,
              costPrice: d.costPrice ?? null,
            },
          },
        }),
      },
    });
    await prisma.auditLog.create({ data: { businessId, userId: req.user!.id, action: "product.create", entity: "Product", entityId: created.id } });
    res.status(201).json(await loadOne(created.id, businessId, storeId));
  } catch (e) {
    if (duplicate(e)) return res.status(409).json({ error: "A product with this barcode already exists" });
    throw e;
  }
});

productsRouter.patch("/:id", requirePermission("inventory.update"), async (req, res) => {
  const parsed = updateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid input" });
  const { businessId } = req.user!;
  const exists = await prisma.product.findFirst({ where: { id: req.params.id, businessId, active: true } });
  if (!exists) return res.status(404).json({ error: "Product not found" });
  if (!(await validCategory(businessId, parsed.data.categoryId))) return res.status(400).json({ error: "Invalid category" });

  try {
    await prisma.product.update({ where: { id: exists.id }, data: toData(parsed.data) });
  } catch (e) {
    if (duplicate(e)) return res.status(409).json({ error: "A product with this barcode already exists" });
    throw e;
  }
  res.json(await loadOne(exists.id, businessId, await resolveStore(req)));
});

// Receive a new batch for an existing product in the current store.
const receiveBatchSchema = z.object({
  batchNumber: z.string().trim().min(1, "Batch number is required").max(64),
  quantity: z.number().int().min(1, "Quantity must be at least 1"),
  expiryDate: z.string().optional().nullable(),
  costPrice: z.number().min(0).optional().nullable(),
});

productsRouter.post("/:id/batches", requireAnyPermission("inventory.update", "inventory.receive"), async (req, res) => {
  const parsed = receiveBatchSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid batch" });

  const { businessId } = req.user!;
  const product = await prisma.product.findFirst({ where: { id: req.params.id, businessId, active: true } });
  if (!product) return res.status(404).json({ error: "Product not found" });

  const storeId = await resolveStore(req);
  const d = parsed.data;
  const expiry = d.expiryDate ? new Date(d.expiryDate) : null;
  if (expiry && Number.isNaN(expiry.getTime())) {
    return res.status(400).json({ error: "Invalid expiry date" });
  }

  await prisma.$transaction(async (tx) => {
    await tx.productBatch.create({
      data: {
        businessId,
        storeId,
        productId: product.id,
        batchNumber: d.batchNumber,
        expiryDate: expiry,
        quantityReceived: d.quantity,
        remainingQuantity: d.quantity,
        costPrice: d.costPrice !== undefined ? d.costPrice : product.costPrice,
      },
    });
    await syncProductStockLevel(tx, storeId, product.id);
    await tx.auditLog.create({
      data: {
        businessId,
        userId: req.user!.id,
        action: "batch.receive",
        entity: "Product",
        entityId: product.id,
        meta: { storeId, batchNumber: d.batchNumber, quantity: d.quantity, expiryDate: d.expiryDate ?? null },
      },
    });
  });

  res.status(201).json(await loadOne(product.id, businessId, storeId));
});

// Stock adjustment (+ receive / - damaged or corrected) for the current store.
productsRouter.post("/:id/stock", requirePermission("inventory.update"), async (req, res) => {
  const parsed = z.object({
    delta: z.number().int().refine((n) => n !== 0, "Enter a non-zero amount"),
    batchNumber: z.string().trim().max(64).optional(),
    expiryDate: z.string().optional().nullable(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid input" });
  const { businessId } = req.user!;
  const product = await prisma.product.findFirst({ where: { id: req.params.id, businessId, active: true } });
  if (!product) return res.status(404).json({ error: "Product not found" });

  const storeId = await resolveStore(req);
  try {
    await prisma.$transaction(async (tx) => {
      if (parsed.data.delta > 0) {
        const batchNumber = parsed.data.batchNumber || `ADJ-${Date.now().toString(36).toUpperCase()}`;
        await tx.productBatch.create({
          data: {
            businessId,
            storeId,
            productId: product.id,
            batchNumber,
            expiryDate: parsed.data.expiryDate ? new Date(parsed.data.expiryDate) : product.expiryDate,
            quantityReceived: parsed.data.delta,
            remainingQuantity: parsed.data.delta,
            costPrice: product.costPrice,
          },
        });
        await syncProductStockLevel(tx, storeId, product.id);
      } else {
        await deductFefoInTx(tx, {
          businessId,
          storeId,
          productId: product.id,
          productName: product.name,
          quantity: Math.abs(parsed.data.delta),
        });
      }
      await tx.auditLog.create({
        data: { businessId, userId: req.user!.id, action: "stock.adjust", entity: "Product", entityId: product.id, meta: { delta: parsed.data.delta, storeId } },
      });
    });
  } catch (e) {
    if (e instanceof FefoStockError) return res.status(400).json({ error: e.message });
    throw e;
  }
  res.json(await loadOne(product.id, businessId, storeId));
});

// "Delete" hides the product but keeps sales and purchase history intact.
productsRouter.delete("/:id", requirePermission("inventory.delete"), async (req, res) => {
  const { businessId } = req.user!;
  const p = await prisma.product.findFirst({ where: { id: req.params.id, businessId, active: true } });
  if (!p) return res.status(404).json({ error: "Product not found" });
  await prisma.product.update({ where: { id: p.id }, data: { active: false, barcode: null } });
  await prisma.auditLog.create({ data: { businessId, userId: req.user!.id, action: "product.delete", entity: "Product", entityId: p.id } });
  res.json({ message: "Product deleted" });
});
