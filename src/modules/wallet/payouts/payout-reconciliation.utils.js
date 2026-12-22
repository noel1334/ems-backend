/**
 * Read-only reconciliation backoff. This schedules provider status lookups only;
 * it never retries or submits a transfer.
 */
export function getWithdrawalReconciliationDelayMs(attempt) {
  const n = Math.max(1, Math.floor(Number(attempt) || 1));
  if (n >= 8) return 7 * 24 * 60 * 60 * 1000;
  return Math.min(60 * 60 * 1000, 60 * 1000 * (2 ** (n - 1)));
}
