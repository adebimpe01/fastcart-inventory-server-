import { Prisma } from "@prisma/client";
import { startOfDay } from "../lib/time";

export interface BatchCandidate {
  id: string;
  batchNumber: string;
  expiryDate: Date | string | null;
  remainingQuantity: number;
  receivedAt: Date | string;
  createdAt: Date | string;
}

export interface BatchAllocation {
  batchId: string;
  batchNumber: string;
  expiryDate: Date | null;
  quantity: number;
}

export class FefoStockError extends Error {}

function toTime(d: Date | string): number {
  return d instanceof Date ? d.getTime() : new Date(d).getTime();
}

export function isBatchExpired(expiryDate: Date | string | null, today: Date): boolean {
  if (!expiryDate) return false;
  const exp = expiryDate instanceof Date ? expiryDate : new Date(expiryDate);
  return exp.getTime() < today.getTime();
}

/**
 * Pure FEFO (First Expired, First Out) allocator:
 * 1. Excludes batches with remainingQuantity <= 0 or expiryDate < today.
 * 2. Sorts earliest expiryDate first; batches without expiryDate come last.
 * 3. Tie-breaks identical expiry dates by earliest receivedAt, then createdAt, then id.
 */
export function allocateFefoBatches(
  batches: BatchCandidate[],
  requestedQuantity: number,
  today: Date = startOfDay(new Date())
): { allocations: BatchAllocation[]; totalAvailable: number; insufficient: boolean } {
  if (requestedQuantity <= 0) {
    return { allocations: [], totalAvailable: 0, insufficient: false };
  }

  const sellable = batches
    .filter((b) => b.remainingQuantity > 0 && !isBatchExpired(b.expiryDate, today))
    .sort((a, b) => {
      const aExp = a.expiryDate ? toTime(a.expiryDate) : Number.POSITIVE_INFINITY;
      const bExp = b.expiryDate ? toTime(b.expiryDate) : Number.POSITIVE_INFINITY;
      if (aExp !== bExp) return aExp - bExp;

      const aRec = toTime(a.receivedAt);
      const bRec = toTime(b.receivedAt);
      if (aRec !== bRec) return aRec - bRec;

      const aCre = toTime(a.createdAt);
      const bCre = toTime(b.createdAt);
      if (aCre !== bCre) return aCre - bCre;

      return a.id.localeCompare(b.id);
    });

  const totalAvailable = sellable.reduce((sum, b) => sum + b.remainingQuantity, 0);
  if (totalAvailable < requestedQuantity) {
    return { allocations: [], totalAvailable, insufficient: true };
  }

  const allocations: BatchAllocation[] = [];
  let remainingNeed = requestedQuantity;

  for (const batch of sellable) {
    if (remainingNeed <= 0) break;
    const take = Math.min(batch.remainingQuantity, remainingNeed);
    allocations.push({
      batchId: batch.id,
      batchNumber: batch.batchNumber,
      expiryDate: batch.expiryDate ? new Date(batch.expiryDate) : null,
      quantity: take,
    });
    remainingNeed -= take;
  }

  return { allocations, totalAvailable, insufficient: false };
}

/**
 * Recomputes StockLevel.quantity for (storeId, productId) from ProductBatch remaining quantities.
 */
export async function syncProductStockLevel(
  tx: Prisma.TransactionClient,
  storeId: string,
  productId: string
): Promise<number> {
  const agg = await tx.productBatch.aggregate({
    where: { storeId, productId },
    _sum: { remainingQuantity: true },
  });
  const total = agg._sum.remainingQuantity ?? 0;

  await tx.stockLevel.upsert({
    where: { storeId_productId: { storeId, productId } },
    update: { quantity: total },
    create: { storeId, productId, quantity: total },
  });

  return total;
}

/**
 * Locks candidate ProductBatch rows with FOR UPDATE inside a transaction,
 * allocates using FEFO, decrements remainingQuantity, and syncs StockLevel.
 */
export async function deductFefoInTx(
  tx: Prisma.TransactionClient,
  params: {
    businessId: string;
    storeId: string;
    productId: string;
    productName: string;
    quantity: number;
    today?: Date;
  }
): Promise<BatchAllocation[]> {
  const today = params.today ?? startOfDay(new Date());

  const lockedBatches = await tx.$queryRaw<BatchCandidate[]>`
    SELECT "id", "batchNumber", "expiryDate", "remainingQuantity", "receivedAt", "createdAt"
    FROM "ProductBatch"
    WHERE "businessId" = ${params.businessId}
      AND "storeId" = ${params.storeId}
      AND "productId" = ${params.productId}
      AND "remainingQuantity" > 0
    ORDER BY "expiryDate" ASC NULLS LAST, "receivedAt" ASC, "createdAt" ASC
    FOR UPDATE
  `;

  const { allocations, totalAvailable, insufficient } = allocateFefoBatches(
    lockedBatches,
    params.quantity,
    today
  );

  if (insufficient) {
    const hasExpiredOnly =
      lockedBatches.length > 0 &&
      totalAvailable === 0 &&
      lockedBatches.some((b) => isBatchExpired(b.expiryDate, today));
    if (hasExpiredOnly) {
      throw new FefoStockError(`“${params.productName}” only has expired batches left and can't be sold`);
    }
    throw new FefoStockError(`Only ${totalAvailable} non-expired unit${totalAvailable === 1 ? "" : "s"} of “${params.productName}” in stock`);
  }

  for (const alloc of allocations) {
    const updated = await tx.productBatch.updateMany({
      where: {
        id: alloc.batchId,
        businessId: params.businessId,
        storeId: params.storeId,
        remainingQuantity: { gte: alloc.quantity },
      },
      data: { remainingQuantity: { decrement: alloc.quantity } },
    });
    if (updated.count !== 1) {
      throw new FefoStockError(`Stock changed for “${params.productName}”. Please try again.`);
    }
  }

  await syncProductStockLevel(tx, params.storeId, params.productId);
  return allocations;
}
