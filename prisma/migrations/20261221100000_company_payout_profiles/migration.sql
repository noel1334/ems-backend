CREATE TYPE "WalletWithdrawalStatus" AS ENUM (
  'PENDING_APPROVAL',
  'APPROVED',
  'AWAITING_AUTHORIZATION',
  'PROCESSING',
  'SUCCESSFUL',
  'FAILED',
  'REVERSED',
  'REJECTED',
  'REQUIRES_REVIEW'
);

CREATE TABLE "company_payout_bank_accounts" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "accountNumberCiphertext" TEXT NOT NULL,
  "accountNumberLast4" TEXT NOT NULL,
  "accountName" TEXT NOT NULL,
  "bankName" TEXT NOT NULL,
  "providerBankCodes" JSONB NOT NULL DEFAULT '{}'::jsonb,
  "createdByUserId" TEXT,
  "updatedByUserId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "company_payout_bank_accounts_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "company_payout_bank_accounts_companyId_fkey"
    FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "company_payout_bank_accounts_companyId_key" ON "company_payout_bank_accounts"("companyId");

CREATE TABLE "wallet_withdrawals" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "provider" "PaymentProvider" NOT NULL,
  "status" "WalletWithdrawalStatus" NOT NULL DEFAULT 'PENDING_APPROVAL',
  "amount" DECIMAL(18,2) NOT NULL,
  "estimatedFee" DECIMAL(18,2),
  "currency" TEXT NOT NULL DEFAULT 'NGN',
  "reference" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "destinationAccountCiphertext" TEXT NOT NULL,
  "destinationAccountLast4" TEXT NOT NULL,
  "destinationAccountName" TEXT NOT NULL,
  "destinationBankName" TEXT NOT NULL,
  "destinationBankCode" TEXT NOT NULL,
  "narration" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "requestedByUserId" TEXT NOT NULL,
  "reviewedByUserId" TEXT,
  "reviewNote" TEXT,
  "providerTransferId" TEXT,
  "providerStatus" TEXT,
  "providerResponse" JSONB,
  "failureReason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  "submittedAt" TIMESTAMP(3),
  "completedAt" TIMESTAMP(3),
  CONSTRAINT "wallet_withdrawals_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "wallet_withdrawals_companyId_fkey"
    FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "wallet_withdrawals_amount_positive" CHECK ("amount" > 0)
);
CREATE UNIQUE INDEX "wallet_withdrawals_reference_key" ON "wallet_withdrawals"("reference");
CREATE UNIQUE INDEX "wallet_withdrawals_companyId_idempotencyKey_key" ON "wallet_withdrawals"("companyId", "idempotencyKey");
CREATE INDEX "wallet_withdrawals_companyId_status_createdAt_idx" ON "wallet_withdrawals"("companyId", "status", "createdAt");
CREATE INDEX "wallet_withdrawals_companyId_provider_createdAt_idx" ON "wallet_withdrawals"("companyId", "provider", "createdAt");
CREATE INDEX "wallet_withdrawals_providerTransferId_idx" ON "wallet_withdrawals"("providerTransferId");
