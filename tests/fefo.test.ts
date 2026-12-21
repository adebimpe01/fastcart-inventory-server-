import test from "node:test";
import assert from "node:assert/strict";
import {
  allocateFefoBatches,
  BatchCandidate,
  deductFefoInTx,
  FefoStockError,
} from "../src/services/fefo";

const TODAY = new Date("2026-12-21T00:00:00.000Z");

const makeBatch = (
  id: string,
  batchNumber: string,
  expiryIso: string | null,
  remainingQuantity: number,
  receivedIso = "2026-12-01T00:00:00.000Z"
): BatchCandidate => ({
  id,
  batchNumber,
  expiryDate: expiryIso ? new Date(expiryIso) : null,
  remainingQuantity,
  receivedAt: new Date(receivedIso),
  createdAt: new Date(receivedIso),
});

test("FEFO 1: sale using a single earliest-expiring batch", () => {
  const batches = [
    makeBatch("b2", "BATCH-B", "2027-03-01", 50),
    makeBatch("b1", "BATCH-A", "2027-01-15", 40),
  ];
  const res = allocateFefoBatches(batches, 25, TODAY);
  assert.equal(res.insufficient, false);
  assert.equal(res.totalAvailable, 90);
  assert.deepEqual(
    res.allocations.map((a) => ({ batchNumber: a.batchNumber, quantity: a.quantity })),
    [{ batchNumber: "BATCH-A", quantity: 25 }]
  );
});

test("FEFO 2: sale spanning multiple batches (Paracetamol 40 + 50 + 60, sell 50)", () => {
  const batches = [
    makeBatch("b3", "BATCH-C", "2027-06-01", 60),
    makeBatch("b1", "BATCH-A", "2027-01-01", 40),
    makeBatch("b2", "BATCH-B", "2027-03-01", 50),
  ];
  const res = allocateFefoBatches(batches, 50, TODAY);
  assert.equal(res.insufficient, false);
  assert.deepEqual(
    res.allocations.map((a) => ({ batchNumber: a.batchNumber, quantity: a.quantity })),
    [
      { batchNumber: "BATCH-A", quantity: 40 },
      { batchNumber: "BATCH-B", quantity: 10 },
    ]
  );
});

test("FEFO 3: two batches with identical expiry date tie-break by receivedAt", () => {
  const batches = [
    makeBatch("b2", "BATCH-NEWER", "2027-02-01", 20, "2026-12-10T00:00:00.000Z"),
    makeBatch("b1", "BATCH-OLDER", "2027-02-01", 15, "2026-12-01T00:00:00.000Z"),
  ];
  const res = allocateFefoBatches(batches, 20, TODAY);
  assert.equal(res.insufficient, false);
  assert.deepEqual(
    res.allocations.map((a) => ({ batchNumber: a.batchNumber, quantity: a.quantity })),
    [
      { batchNumber: "BATCH-OLDER", quantity: 15 },
      { batchNumber: "BATCH-NEWER", quantity: 5 },
    ]
  );
});

test("FEFO 4: expired batches are skipped and cannot be sold", () => {
  const batches = [
    makeBatch("b1", "EXPIRED-1", "2026-12-01", 30),
    makeBatch("b2", "FRESH-1", "2027-02-01", 10),
  ];
  const res = allocateFefoBatches(batches, 10, TODAY);
  assert.equal(res.insufficient, false);
  assert.equal(res.totalAvailable, 10);
  assert.deepEqual(
    res.allocations.map((a) => ({ batchNumber: a.batchNumber, quantity: a.quantity })),
    [{ batchNumber: "FRESH-1", quantity: 10 }]
  );

  // Only expired stock left
  const onlyExpired = allocateFefoBatches([makeBatch("b1", "EXPIRED-1", "2026-12-01", 30)], 5, TODAY);
  assert.equal(onlyExpired.insufficient, true);
  assert.equal(onlyExpired.totalAvailable, 0);
});

test("FEFO 5: insufficient stock never deducts more than available", () => {
  const batches = [
    makeBatch("b1", "BATCH-A", "2027-01-01", 12),
    makeBatch("b2", "BATCH-B", "2027-03-01", 8),
  ];
  const res = allocateFefoBatches(batches, 25, TODAY);
  assert.equal(res.insufficient, true);
  assert.equal(res.totalAvailable, 20);
  assert.equal(res.allocations.length, 0);
});

test("FEFO 6 & 9: transactional deduction prevents overselling on simultaneous sales and isolates stores/businesses", async () => {
  interface MemBatch extends BatchCandidate {
    businessId: string;
    storeId: string;
    productId: string;
  }

  const dbBatches: MemBatch[] = [
    { ...makeBatch("b1", "S1-A", "2027-01-10", 10), businessId: "biz1", storeId: "store1", productId: "prod1" },
    { ...makeBatch("b2", "S2-A", "2027-01-05", 50), businessId: "biz1", storeId: "store2", productId: "prod1" },
    { ...makeBatch("b3", "B2-A", "2027-01-02", 50), businessId: "biz2", storeId: "store9", productId: "prod1" },
  ];

  // Simple mutex simulating PostgreSQL FOR UPDATE row lock per product
  let lock = Promise.resolve();
  const withTxLock = async <T>(fn: (tx: any) => Promise<T>): Promise<T> => {
    const prev = lock;
    let release!: () => void;
    lock = new Promise<void>((r) => { release = r; });
    await prev;
    try {
      const tx = {
        $queryRaw: async () =>
          dbBatches.filter((b) => b.businessId === "biz1" && b.storeId === "store1" && b.productId === "prod1" && b.remainingQuantity > 0),
        productBatch: {
          updateMany: async ({ where, data }: any) => {
            const row = dbBatches.find((b) => b.id === where.id && b.remainingQuantity >= where.remainingQuantity.gte);
            if (!row) return { count: 0 };
            row.remainingQuantity -= data.remainingQuantity.decrement;
            return { count: 1 };
          },
          aggregate: async ({ where }: any) => ({
            _sum: {
              remainingQuantity: dbBatches
                .filter((b) => b.storeId === where.storeId && b.productId === where.productId)
                .reduce((s, b) => s + b.remainingQuantity, 0),
            },
          }),
        },
        stockLevel: {
          upsert: async () => ({}),
        },
      };
      return await fn(tx);
    } finally {
      release();
    }
  };

  // Two cashiers simultaneously try to sell 7 units each when store1 only has 10 units
  const [r1, r2] = await Promise.allSettled([
    withTxLock((tx) => deductFefoInTx(tx, { businessId: "biz1", storeId: "store1", productId: "prod1", productName: "Paracetamol", quantity: 7, today: TODAY })),
    withTxLock((tx) => deductFefoInTx(tx, { businessId: "biz1", storeId: "store1", productId: "prod1", productName: "Paracetamol", quantity: 7, today: TODAY })),
  ]);

  const fulfilled = [r1, r2].filter((r) => r.status === "fulfilled");
  const rejected = [r1, r2].filter((r): r is PromiseRejectedResult => r.status === "rejected");

  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason instanceof FefoStockError, true);
  // Store 1 has 3 left, Store 2 and Biz 2 were completely untouched
  assert.equal(dbBatches[0].remainingQuantity, 3);
  assert.equal(dbBatches[1].remainingQuantity, 50);
  assert.equal(dbBatches[2].remainingQuantity, 50);
});

test("FEFO 7: new batch without expiry never takes priority over batches with known expiry", () => {
  const batches = [
    makeBatch("b-noexp", "NO-EXP", null, 100, "2026-11-01T00:00:00.000Z"),
    makeBatch("b-exp", "HAS-EXP", "2027-05-01", 10, "2026-12-15T00:00:00.000Z"),
  ];
  const res = allocateFefoBatches(batches, 15, TODAY);
  assert.equal(res.insufficient, false);
  assert.deepEqual(
    res.allocations.map((a) => ({ batchNumber: a.batchNumber, quantity: a.quantity })),
    [
      { batchNumber: "HAS-EXP", quantity: 10 },
      { batchNumber: "NO-EXP", quantity: 5 },
    ]
  );
});

test("FEFO 8: refund involving multiple batches restores exact original batch quantities", () => {
  const batches = [
    makeBatch("b1", "BATCH-A", "2027-01-01", 40),
    makeBatch("b2", "BATCH-B", "2027-03-01", 50),
  ];
  const { allocations } = allocateFefoBatches(batches, 50, TODAY);

  // Deduct
  for (const a of allocations) {
    const b = batches.find((x) => x.id === a.batchId)!;
    b.remainingQuantity -= a.quantity;
  }
  assert.equal(batches[0].remainingQuantity, 0);
  assert.equal(batches[1].remainingQuantity, 40);

  // Refund restores exact allocations
  for (const a of allocations) {
    const b = batches.find((x) => x.id === a.batchId)!;
    b.remainingQuantity += a.quantity;
  }
  assert.equal(batches[0].remainingQuantity, 40);
  assert.equal(batches[1].remainingQuantity, 50);
});
