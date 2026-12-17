-- Reusable company-scoped daily bonus types and immutable assignment snapshots.
CREATE TABLE "daily_bonus_catalog" (
  "id" TEXT NOT NULL, "companyId" TEXT NOT NULL, "name" TEXT NOT NULL,
  "description" TEXT, "category" TEXT NOT NULL DEFAULT 'GENERAL',
  "defaultAmount" DECIMAL(18,2) NOT NULL, "maximumAmount" DECIMAL(18,2),
  "isTaxable" BOOLEAN NOT NULL DEFAULT true, "isPensionable" BOOLEAN NOT NULL DEFAULT false,
  "isActive" BOOLEAN NOT NULL DEFAULT true, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL, CONSTRAINT "daily_bonus_catalog_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "daily_bonus_catalog_companyId_name_key" ON "daily_bonus_catalog"("companyId", "name");
CREATE INDEX "daily_bonus_catalog_companyId_isActive_category_idx" ON "daily_bonus_catalog"("companyId", "isActive", "category");
ALTER TABLE "daily_bonus_catalog" ADD CONSTRAINT "daily_bonus_catalog_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "daily_bonuses" ADD COLUMN "catalogId" TEXT, ADD COLUMN "catalogName" TEXT, ADD COLUMN "isTaxable" BOOLEAN NOT NULL DEFAULT true, ADD COLUMN "isPensionable" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "daily_bonuses" ADD CONSTRAINT "daily_bonuses_catalogId_fkey" FOREIGN KEY ("catalogId") REFERENCES "daily_bonus_catalog"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "daily_bonuses_catalogId_idx" ON "daily_bonuses"("catalogId");

UPDATE "daily_bonuses" b SET "isTaxable" = s."isTaxable", "isPensionable" = s."isPensionable" FROM "daily_bonus_settings" s WHERE s."companyId" = b."companyId";
