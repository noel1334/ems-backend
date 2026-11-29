ALTER TABLE "company_paystack_connections"
  ADD COLUMN IF NOT EXISTS "transferEligibilityStatus" TEXT NOT NULL DEFAULT 'UNKNOWN',
  ADD COLUMN IF NOT EXISTS "transferEligibilityMessage" TEXT,
  ADD COLUMN IF NOT EXISTS "transferEligibilityCheckedAt" TIMESTAMP(3);
