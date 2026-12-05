
import { Router } from "express";
import { prisma } from "../lib/prisma";
import { requireAuth } from "../middleware/auth";

export const searchRouter = Router();

searchRouter.use(requireAuth);

searchRouter.get("/", async (req, res) => {
  const user = req.user!;
  const q = typeof req.query.q === "string"
    ? req.query.q.trim().slice(0, 100)
    : "";

  if (q.length < 2) {
    return res.json({
      products: [],
      customers: [],
      sales: [],
    });
  }

  const canView = (permission: string) =>
    user.role === "OWNER" || user.permissions.includes(permission as any);

  const businessId = user.businessId;

  const [products, customers, sales] = await Promise.all([
    canView("inventory.view")
      ? prisma.product.findMany({
          where: {
            businessId,
            active: true,
            OR: [
              { name: { contains: q, mode: "insensitive" } },
              { sku: { contains: q, mode: "insensitive" } },
              { barcode: { contains: q } },
            ],
          },
          select: {
            id: true,
            name: true,
            sku: true,
            barcode: true,
          },
          take: 5,
          orderBy: { name: "asc" },
        })
      : Promise.resolve([]),

    canView("customers.view")
      ? prisma.customer.findMany({
          where: {
            businessId,
            OR: [
              { fullName: { contains: q, mode: "insensitive" } },
              { email: { contains: q, mode: "insensitive" } },
              { phone: { contains: q } },
            ],
          },
          select: {
            id: true,
            fullName: true,
            email: true,
            phone: true,
          },
          take: 5,
          orderBy: { fullName: "asc" },
        })
      : Promise.resolve([]),

    canView("sales.viewAll")
      ? prisma.sale.findMany({
          where: {
            businessId,
            OR: [
              { receiptNo: { contains: q, mode: "insensitive" } },
              {
                customer: {
                  is: {
                    fullName: { contains: q, mode: "insensitive" },
                  },
                },
              },
              {
                cashier: {
                  fullName: { contains: q, mode: "insensitive" },
                },
              },
            ],
          },
          select: {
            id: true,
            receiptNo: true,
            total: true,
            paymentMethod: true,
            createdAt: true,
            customer: {
              select: { fullName: true },
            },
            cashier: {
              select: { fullName: true },
            },
          },
          take: 5,
          orderBy: { createdAt: "desc" },
        })
      : Promise.resolve([]),
  ]);

  res.json({
    products,
    customers,
    sales: sales.map((sale) => ({
      ...sale,
      total: Number(sale.total),
    })),
  });
});
