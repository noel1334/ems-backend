-- Keep payroll recalculation history and track amounts owed after an employee has already been paid.
ALTER TYPE "PayrollStatus" ADD VALUE IF NOT EXISTS 'PARTIALLY_PAID';

ALTER TABLE "payroll_periods"
  ADD COLUMN "currentCalculationVersion" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "recalculationPending" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "payroll_calculation_versions" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "periodId" TEXT NOT NULL,
  "version" INTEGER NOT NULL,
  "reason" TEXT,
  "snapshot" JSONB,
  "createdBy" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "payroll_calculation_versions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "payroll_calculation_versions_periodId_version_key" ON "payroll_calculation_versions"("periodId", "version");
CREATE INDEX "payroll_calculation_versions_companyId_periodId_createdAt_idx" ON "payroll_calculation_versions"("companyId", "periodId", "createdAt");
ALTER TABLE "payroll_calculation_versions" ADD CONSTRAINT "payroll_calculation_versions_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "payroll_calculation_versions" ADD CONSTRAINT "payroll_calculation_versions_periodId_fkey" FOREIGN KEY ("periodId") REFERENCES "payroll_periods"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Seed version 1 metadata for periods already present. Their original values remain in payroll_items.
INSERT INTO "payroll_calculation_versions" ("id", "companyId", "periodId", "version", "reason", "snapshot", "createdAt")
SELECT md5(random()::text || clock_timestamp()::text || p."id"), p."companyId", p."id", 1,
       'Initial historical calculation version; original payroll rows retained.', NULL, p."createdAt"
FROM "payroll_periods" p;

CREATE TABLE "payroll_adjustments" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "originPeriodId" TEXT NOT NULL,
  "sourceVersion" INTEGER NOT NULL,
  "appliedPeriodId" TEXT,
  "appliedPayrollItemId" TEXT,
  "amount" DECIMAL(18,2) NOT NULL,
  "adjustmentType" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'OUTSTANDING',
  "reason" TEXT NOT NULL,
  "createdBy" TEXT,
  "approvedBy" TEXT,
  "approvedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "payroll_adjustments_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "payroll_adjustments_companyId_employeeId_status_idx" ON "payroll_adjustments"("companyId", "employeeId", "status");
CREATE INDEX "payroll_adjustments_originPeriodId_employeeId_sourceVersion_idx" ON "payroll_adjustments"("originPeriodId", "employeeId", "sourceVersion");
CREATE INDEX "payroll_adjustments_appliedPeriodId_status_idx" ON "payroll_adjustments"("appliedPeriodId", "status");
ALTER TABLE "payroll_adjustments" ADD CONSTRAINT "payroll_adjustments_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "payroll_adjustments" ADD CONSTRAINT "payroll_adjustments_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "payroll_adjustments" ADD CONSTRAINT "payroll_adjustments_originPeriodId_fkey" FOREIGN KEY ("originPeriodId") REFERENCES "payroll_periods"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "payroll_adjustments" ADD CONSTRAINT "payroll_adjustments_appliedPeriodId_fkey" FOREIGN KEY ("appliedPeriodId") REFERENCES "payroll_periods"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "payroll_adjustments" ADD CONSTRAINT "payroll_adjustments_appliedPayrollItemId_fkey" FOREIGN KEY ("appliedPayrollItemId") REFERENCES "payroll_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;
