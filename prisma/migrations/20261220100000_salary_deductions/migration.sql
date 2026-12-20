CREATE TYPE "SalaryDeductionStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'APPLIED');

CREATE TABLE "salary_deductions" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "deductionDate" TIMESTAMP(3) NOT NULL,
  "amount" DECIMAL(18,2) NOT NULL,
  "reason" TEXT NOT NULL,
  "category" TEXT NOT NULL DEFAULT 'OTHER',
  "reference" TEXT,
  "status" "SalaryDeductionStatus" NOT NULL DEFAULT 'PENDING',
  "rejectionReason" TEXT,
  "payrollPeriodId" TEXT,
  "createdByUserId" TEXT,
  "approvedByUserId" TEXT,
  "approvedAt" TIMESTAMP(3),
  "appliedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "salary_deductions_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "salary_deductions_companyId_deductionDate_status_idx" ON "salary_deductions"("companyId", "deductionDate", "status");
CREATE INDEX "salary_deductions_companyId_employeeId_status_idx" ON "salary_deductions"("companyId", "employeeId", "status");
CREATE INDEX "salary_deductions_companyId_payrollPeriodId_status_idx" ON "salary_deductions"("companyId", "payrollPeriodId", "status");
ALTER TABLE "salary_deductions" ADD CONSTRAINT "salary_deductions_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "salary_deductions" ADD CONSTRAINT "salary_deductions_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "salary_deductions" ADD CONSTRAINT "salary_deductions_payrollPeriodId_fkey" FOREIGN KEY ("payrollPeriodId") REFERENCES "payroll_periods"("id") ON DELETE SET NULL ON UPDATE CASCADE;
