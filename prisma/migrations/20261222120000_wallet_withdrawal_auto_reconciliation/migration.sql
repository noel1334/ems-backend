-- Track automatic, read-only provider status reconciliation for company wallet withdrawals.
-- This migration does not submit transfers, change balances, or alter payroll records.
ALTER TABLE "wallet_withdrawals"
  ADD COLUMN "reconciliationAttempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "lastReconciledAt" TIMESTAMP(3),
  ADD COLUMN "nextReconciliationAt" TIMESTAMP(3);

CREATE INDEX "wallet_withdrawals_reconciliation_due_idx"
  ON "wallet_withdrawals"("status", "nextReconciliationAt", "createdAt");
