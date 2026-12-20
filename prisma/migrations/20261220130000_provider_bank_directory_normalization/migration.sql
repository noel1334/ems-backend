-- Provider bank-directory normalisation is an application-layer change.
-- This no-op migration records the deployment version without altering data
-- or schema; no bank codes or employee bank-account records are rewritten.
SELECT 1;
