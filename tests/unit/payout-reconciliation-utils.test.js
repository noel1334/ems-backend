import { describe, expect, it } from "vitest";
import { getWithdrawalReconciliationDelayMs } from "../../src/modules/wallet/payouts/payout-reconciliation.utils.js";

describe("wallet withdrawal reconciliation backoff", () => {
  it("starts with a one-minute status check", () => {
    expect(getWithdrawalReconciliationDelayMs(1)).toBe(60_000);
  });

  it("uses exponential backoff and caps normal polling at one hour", () => {
    expect(getWithdrawalReconciliationDelayMs(2)).toBe(120_000);
    expect(getWithdrawalReconciliationDelayMs(7)).toBe(60 * 60 * 1000);
  });

  it("slows repeated unresolved cases to daily manual-review cadence", () => {
    expect(getWithdrawalReconciliationDelayMs(8)).toBe(7 * 24 * 60 * 60 * 1000);
    expect(getWithdrawalReconciliationDelayMs(20)).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it("normalizes invalid attempts safely", () => {
    expect(getWithdrawalReconciliationDelayMs(0)).toBe(60_000);
    expect(getWithdrawalReconciliationDelayMs("invalid")).toBe(60_000);
  });
});
