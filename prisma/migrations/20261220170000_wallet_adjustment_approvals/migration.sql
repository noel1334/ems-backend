-- Company wallet maker-checker adjustment requests.
-- This is additive: existing wallet balances, payment records, and payroll payout records are untouched.

CREATE TYPE "WalletAdjustmentDirection" AS ENUM ('CREDIT', 'DEBIT');
CREATE TYPE "WalletAdjustmentStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

CREATE TABLE "wallet_adjustment_requests" (
    "id" TEXT NOT NULL,
    "walletId" TEXT NOT NULL,
    "account" "WalletAccount" NOT NULL DEFAULT 'GENERAL',
    "direction" "WalletAdjustmentDirection" NOT NULL,
    "status" "WalletAdjustmentStatus" NOT NULL DEFAULT 'PENDING',
    "amount" DECIMAL(18,2) NOT NULL,
    "reason" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "idempotencyKey" TEXT,
    "requestedByUserId" TEXT NOT NULL,
    "reviewedByUserId" TEXT,
    "reviewNote" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "ledgerEntryId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "wallet_adjustment_requests_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "wallet_adjustment_requests_amount_positive_check" CHECK ("amount" > 0),
    CONSTRAINT "wallet_adjustment_requests_walletId_fkey" FOREIGN KEY ("walletId") REFERENCES "wallets"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "wallet_adjustment_requests_reference_key" ON "wallet_adjustment_requests"("reference");
CREATE UNIQUE INDEX "wallet_adjustment_requests_ledgerEntryId_key" ON "wallet_adjustment_requests"("ledgerEntryId");
CREATE UNIQUE INDEX "wallet_adjustment_requests_walletId_idempotencyKey_key" ON "wallet_adjustment_requests"("walletId", "idempotencyKey");
CREATE INDEX "wallet_adjustment_requests_walletId_status_createdAt_idx" ON "wallet_adjustment_requests"("walletId", "status", "createdAt");
CREATE INDEX "wallet_adjustment_requests_requestedByUserId_idx" ON "wallet_adjustment_requests"("requestedByUserId");
CREATE INDEX "wallet_adjustment_requests_reviewedByUserId_idx" ON "wallet_adjustment_requests"("reviewedByUserId");
