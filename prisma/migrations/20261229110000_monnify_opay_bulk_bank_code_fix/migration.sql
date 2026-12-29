-- No database schema change is required for the Monnify OPay bulk bank-code fix.
-- This migration is intentionally a harmless deployment checkpoint so Render's
-- existing prisma:deploy step applies and records the patch consistently.
SELECT 1;
