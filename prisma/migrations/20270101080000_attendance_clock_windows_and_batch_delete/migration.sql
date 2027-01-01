-- Optional, per-attendance allowed windows for clock-in and clock-out.
ALTER TABLE "attendances"
  ADD COLUMN IF NOT EXISTS "checkInWindowStartAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "checkInWindowEndAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "checkOutWindowStartAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "checkOutWindowEndAt" TIMESTAMP(3);
