-- Supports the company-scoped status/date filters used by salary deduction review and batch approval screens.
CREATE INDEX "salary_deductions_companyId_status_deductionDate_createdAt_idx"
ON "salary_deductions"("companyId", "status", "deductionDate", "createdAt");
