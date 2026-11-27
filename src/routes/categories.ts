import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { requireAuth } from "../middleware/auth";
import { requirePermission } from "../middleware/permission";

export const categoriesRouter = Router();
categoriesRouter.use(requireAuth);

categoriesRouter.get("/", requirePermission("inventory.view"), async (req, res) => {
  const cats = await prisma.category.findMany({
    where: { businessId: req.user!.businessId }, orderBy: { name: "asc" },
    include: { _count: { select: { products: { where: { active: true } } } } },
  });
  res.json(cats.map((c) => ({ id: c.id, name: c.name, productCount: c._count.products })));
});

categoriesRouter.post("/", requirePermission("inventory.update"), async (req, res) => {
  const p = z.object({ name: z.string().trim().min(1, "Name is required").max(60) }).safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message ?? "Invalid input" });
  const { businessId } = req.user!;
  const dup = await prisma.category.findFirst({ where: { businessId, name: { equals: p.data.name, mode: "insensitive" } } });
  if (dup) return res.status(409).json({ error: "That category already exists" });
  const c = await prisma.category.create({ data: { businessId, name: p.data.name } });
  res.status(201).json({ id: c.id, name: c.name, productCount: 0 });
});

categoriesRouter.delete("/:id", requirePermission("inventory.delete"), async (req, res) => {
  const { businessId } = req.user!;
  const c = await prisma.category.findFirst({ where: { id: req.params.id, businessId } });
  if (!c) return res.status(404).json({ error: "Category not found" });
  const inUse = await prisma.product.count({ where: { categoryId: c.id, active: true } });
  if (inUse > 0) return res.status(400).json({ error: "Move or delete the products in this category first" });
  await prisma.category.delete({ where: { id: c.id } });
  res.json({ message: "Category deleted" });
});
