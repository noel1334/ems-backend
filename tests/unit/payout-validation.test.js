import { describe, expect, it } from "vitest";
import {
  saveCompanyPayoutBankAccountSchema,
  createWalletWithdrawalSchema,
  walletWithdrawalOtpSchema,
} from "../../src/modules/wallet/payouts/payout.validation.js";

describe("provider-backed wallet payout validation", () => {
  it("requires provider-specific bank codes instead of sharing bank codes between gateways", () => {
    expect(saveCompanyPayoutBankAccountSchema.safeParse({
      accountNumber: "0123456789", accountName: "Example Company", bankName: "Access Bank",
      providerBankCodes: { PAYSTACK: "044", FLUTTERWAVE: "044" },
    }).success).toBe(true);
    expect(saveCompanyPayoutBankAccountSchema.safeParse({
      accountNumber: "0123456789", accountName: "Example Company", bankName: "Access Bank",
      providerBankCodes: {},
    }).success).toBe(false);
  });

  it("requires an idempotency key and reason for each withdrawal", () => {
    const valid = { provider: "MONNIFY", amount: 1000, idempotencyKey: "withdrawal-test-key-001", reason: "Company operating expense" };
    expect(createWalletWithdrawalSchema.safeParse(valid).success).toBe(true);
    expect(createWalletWithdrawalSchema.safeParse({ ...valid, idempotencyKey: "short" }).success).toBe(false);
    expect(createWalletWithdrawalSchema.safeParse({ ...valid, reason: "bad" }).success).toBe(false);
  });

  it("accepts an OTP only as a bounded string", () => {
    expect(walletWithdrawalOtpSchema.safeParse({ otp: "123456" }).success).toBe(true);
    expect(walletWithdrawalOtpSchema.safeParse({ otp: "12" }).success).toBe(false);
  });
});
