-- Monnify bank-code identity guard release.
-- No database schema change is required; beneficiary bank codes are
-- revalidated against the tenant's live Monnify directory at runtime.
SELECT 1;
