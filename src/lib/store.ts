import { Request } from "express";
import { prisma } from "./prisma";

// Which branch's stock are we looking at? ?storeId=... (must belong to the business),
// otherwise the user's own store, otherwise the main store.
export async function resolveStore(req: Request): Promise<string> {
  const u = req.user!;
  const headerStore = typeof req.headers["x-store-id"] === "string" ? req.headers["x-store-id"] : undefined;
  const q = typeof req.query.storeId === "string" ? req.query.storeId : headerStore;
  if (q) {
    const s = await prisma.store.findFirst({ where: { id: q, businessId: u.businessId, active: true } });
    if (s) return s.id;
  }
  if (u.storeId) return u.storeId;
  const main = await prisma.store.findFirst({ where: { businessId: u.businessId }, orderBy: { isMain: "desc" } });
  return main!.id;
}
