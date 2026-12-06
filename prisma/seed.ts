import bcrypt from "bcryptjs";
import { PrismaClient } from "@prisma/client";
import { ALL_PERMISSIONS } from "../src/config/permissions";

const prisma = new PrismaClient();

async function main() {
  const email = "owner@fastcart.demo";
  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    console.log("Demo data already seeded (owner@fastcart.demo exists).");
    return;
  }

  const business = await prisma.business.create({
    data: {
      name: "FastCart Demo Mart",
      type: "BOTH",
      phone: "0800-FASTCART",
      email: "hello@fastcart.demo",
      address: "12 Marina Road, Lagos",
      plan: "PRO",
    },
  });

  const store = await prisma.store.create({
    data: {
      businessId: business.id,
      name: "Main Store",
      location: "Marina, Lagos",
      isMain: true,
    },
  });

  const passwordHash = await bcrypt.hash("DemoPass123!", 10);
  await prisma.user.create({
    data: {
      businessId: business.id,
      storeId: null,
      fullName: "Demo Owner",
      email,
      passwordHash,
      role: "OWNER",
      permissions: ALL_PERMISSIONS,
      emailVerified: true,
    },
  });

  const grains = await prisma.category.create({ data: { businessId: business.id, name: "Grains & Staples" } });
  const dairy = await prisma.category.create({ data: { businessId: business.id, name: "Dairy & Beverages" } });
  const pharmacy = await prisma.category.create({ data: { businessId: business.id, name: "Pharmacy" } });

  const items = [
    { name: "Long Grain Parboiled Rice 5kg", categoryId: grains.id, price: 10500, costPrice: 9300, reorderLevel: 5, qty: 20 },
    { name: "Golden Sella Rice 1kg", categoryId: grains.id, price: 2800, costPrice: 2300, reorderLevel: 5, qty: 12 },
    { name: "Refined Palm Oil 1 Litre", categoryId: grains.id, price: 3400, costPrice: 2900, reorderLevel: 8, qty: 18 },
    { name: "UHT Whole Milk 1 Litre", categoryId: dairy.id, price: 2900, costPrice: 2400, reorderLevel: 10, qty: 24 },
    { name: "Paracetamol 500mg (10s)", categoryId: pharmacy.id, price: 450, costPrice: 300, reorderLevel: 15, qty: 40 },
  ];

  for (const item of items) {
    await prisma.product.create({
      data: {
        businessId: business.id,
        categoryId: item.categoryId,
        name: item.name,
        price: item.price,
        costPrice: item.costPrice,
        reorderLevel: item.reorderLevel,
        stock: { create: { storeId: store.id, quantity: item.qty } },
      },
    });
  }

  await prisma.supplier.create({
    data: {
      businessId: business.id,
      name: "Lagos Staple Foods Wholesale",
      phone: "0803-000-0000",
      address: "Iddo Market, Lagos",
    },
  });

  console.log("Seeded FastCart Demo Mart (owner@fastcart.demo / DemoPass123!)");
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
