-- CreateTable
CREATE TABLE "ProductBatch" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "batchNumber" TEXT NOT NULL,
    "expiryDate" TIMESTAMP(3),
    "quantityReceived" INTEGER NOT NULL,
    "remainingQuantity" INTEGER NOT NULL,
    "costPrice" DECIMAL(12,2),
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProductBatch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SaleItemBatch" (
    "id" TEXT NOT NULL,
    "saleItemId" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,

    CONSTRAINT "SaleItemBatch_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ProductBatch_businessId_storeId_productId_idx" ON "ProductBatch"("businessId", "storeId", "productId");

-- CreateIndex
CREATE INDEX "ProductBatch_storeId_productId_expiryDate_idx" ON "ProductBatch"("storeId", "productId", "expiryDate");

-- CreateIndex
CREATE INDEX "SaleItemBatch_saleItemId_idx" ON "SaleItemBatch"("saleItemId");

-- CreateIndex
CREATE INDEX "SaleItemBatch_batchId_idx" ON "SaleItemBatch"("batchId");

-- AddForeignKey
ALTER TABLE "ProductBatch" ADD CONSTRAINT "ProductBatch_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductBatch" ADD CONSTRAINT "ProductBatch_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductBatch" ADD CONSTRAINT "ProductBatch_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SaleItemBatch" ADD CONSTRAINT "SaleItemBatch_saleItemId_fkey" FOREIGN KEY ("saleItemId") REFERENCES "SaleItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SaleItemBatch" ADD CONSTRAINT "SaleItemBatch_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "ProductBatch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Backfill existing positive StockLevel rows into ProductBatch without losing or overwriting data
INSERT INTO "ProductBatch" (
    "id",
    "businessId",
    "storeId",
    "productId",
    "batchNumber",
    "expiryDate",
    "quantityReceived",
    "remainingQuantity",
    "costPrice",
    "receivedAt",
    "createdAt",
    "updatedAt"
)
SELECT
    'mig_' || sl."id",
    st."businessId",
    sl."storeId",
    sl."productId",
    'LEGACY-001',
    p."expiryDate",
    sl."quantity",
    sl."quantity",
    p."costPrice",
    p."createdAt",
    CURRENT_TIMESTAMP,
    CURRENT_TIMESTAMP
FROM "StockLevel" sl
JOIN "Store" st ON st."id" = sl."storeId"
JOIN "Product" p ON p."id" = sl."productId"
WHERE sl."quantity" > 0;
