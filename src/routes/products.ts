import { Router } from "express";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { resolveStore } from "../lib/store";
import { requireAuth } from "../middleware/auth";
import { requirePermission } from "../middleware/permission";

export const productsRouter = Router();
productsRouter.use(requireAuth);

const DAY = 86_400_000;
type Status = "in" | "low" | "out";
type Expiry = "none" | "ok" | "warning" | "critical" | "expired";

// Turns a DB product (+ its stock row for ONE store) into what the UI needs.
function shape(p: any) {
  const quantity: number = p.stock?.[0]?.quantity ?? 0;
  const status: Status = quantity <= 0 ? "out" : quantity <= p.reorderLevel ? "low" : "in";

  let daysToExpiry: number | null = null;
  let expiry: Expiry = "none";
  if (p.expiryDate) {
    const today = new Date(); today.setHours(0, 0, 0, 0);
    daysToExpiry = Math.ceil((new Date(p.expiryDate).getTime() - today.getTime()) / DAY);
    expiry = daysToExpiry < 0 ? "expired" : daysToExpiry <= 7 ? "critical" : daysToExpiry <= 30 ? "warning" : "ok";
  }
  return {
    id: p.id, name: p.name, sku: p.sku, barcode: p.barcode,
    price: Number(p.price), costPrice: p.costPrice != null ? Number(p.costPrice) : null,
    reorderLevel: p.reorderLevel, expiryDate: p.expiryDate,
    category: p.category ? { id: p.category.id, name: p.category.name } : null,
    quantity, status, daysToExpiry, expiry,
  };
}

const include = (storeId: string) => ({ category: true, stock: { where: { storeId } } });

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
const createSchema = base.extend({ initialStock: z.number().int().min(0).default(0) });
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
      data: { ...toData(d), businessId, name: d.name, price: d.price,
        stock: { create: { storeId, quantity: d.initialStock } } },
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

// Stock adjustment (+ receive / - damaged or corrected) for the current store.
productsRouter.post("/:id/stock", requirePermission("inventory.update"), async (req, res) => {
  const parsed = z.object({ delta: z.number().int().refine((n) => n !== 0, "Enter a non-zero amount") }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid input" });
  const { businessId } = req.user!;
  const product = await prisma.product.findFirst({ where: { id: req.params.id, businessId, active: true } });
  if (!product) return res.status(404).json({ error: "Product not found" });

  const storeId = await resolveStore(req);
  const where = { storeId_productId: { storeId, productId: product.id } };
  const current = await prisma.stockLevel.findUnique({ where });
  const next = (current?.quantity ?? 0) + parsed.data.delta;
  if (next < 0) return res.status(400).json({ error: "Stock can't go below zero" });

  await prisma.stockLevel.upsert({ where, update: { quantity: next }, create: { storeId, productId: product.id, quantity: next } });
  await prisma.auditLog.create({ data: { businessId, userId: req.user!.id, action: "stock.adjust", entity: "Product", entityId: product.id, meta: { delta: parsed.data.delta, storeId } } });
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
