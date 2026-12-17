-- Optional company-wide daily bonus policy and employee daily bonus records.
CREATE TYPE "DailyBonusMode" AS ENUM ('MANUAL', 'ATTENDANCE_RATE');
CREATE TYPE "DailyBonusStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'PAID');

CREATE TABLE "daily_bonus_settings" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT false,
  "mode" "DailyBonusMode" NOT NULL DEFAULT 'MANUAL',
  "dailyRate" DECIMAL(18,2) NOT NULL DEFAULT 0,
  "requiresApproval" BOOLEAN NOT NULL DEFAULT true,
  "isTaxable" BOOLEAN NOT NULL DEFAULT true,
  "isPensionable" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "daily_bonus_settings_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "daily_bonus_settings_companyId_key" ON "daily_bonus_settings"("companyId");
ALTER TABLE "daily_bonus_settings" ADD CONSTRAINT "daily_bonus_settings_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "daily_bonuses" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "bonusDate" TIMESTAMP(3) NOT NULL,
  "amount" DECIMAL(18,2) NOT NULL,
  "description" TEXT,
  "rejectionReason" TEXT,
  "status" "DailyBonusStatus" NOT NULL DEFAULT 'PENDING',
  "payrollPeriodId" TEXT,
  "createdByUserId" TEXT,
  "approvedByUserId" TEXT,
  "approvedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "daily_bonuses_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "daily_bonuses_companyId_employeeId_bonusDate_key" ON "daily_bonuses"("companyId", "employeeId", "bonusDate");
CREATE INDEX "daily_bonuses_companyId_bonusDate_status_idx" ON "daily_bonuses"("companyId", "bonusDate", "status");
CREATE INDEX "daily_bonuses_companyId_status_payrollPeriodId_idx" ON "daily_bonuses"("companyId", "status", "payrollPeriodId");
CREATE INDEX "daily_bonuses_employeeId_bonusDate_idx" ON "daily_bonuses"("employeeId", "bonusDate");
ALTER TABLE "daily_bonuses" ADD CONSTRAINT "daily_bonuses_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "daily_bonuses" ADD CONSTRAINT "daily_bonuses_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "daily_bonuses" ADD CONSTRAINT "daily_bonuses_payrollPeriodId_fkey" FOREIGN KEY ("payrollPeriodId") REFERENCES "payroll_periods"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "daily_bonuses" ADD CONSTRAINT "daily_bonuses_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "daily_bonuses" ADD CONSTRAINT "daily_bonuses_approvedByUserId_fkey" FOREIGN KEY ("approvedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
