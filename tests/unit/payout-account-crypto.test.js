import { describe, expect, it, afterEach } from "vitest";
import { encryptPayoutAccountNumber, decryptPayoutAccountNumber } from "../../src/modules/wallet/payouts/payout.crypto.js";

describe("company payout account encryption", () => {
  const originalPaymentKey = process.env.PAYMENT_CREDENTIALS_ENCRYPTION_KEY;
  const originalMonnifyKey = process.env.MONNIFY_CREDENTIALS_ENCRYPTION_KEY;
  afterEach(() => {
    if (originalPaymentKey === undefined) delete process.env.PAYMENT_CREDENTIALS_ENCRYPTION_KEY;
    else process.env.PAYMENT_CREDENTIALS_ENCRYPTION_KEY = originalPaymentKey;
    if (originalMonnifyKey === undefined) delete process.env.MONNIFY_CREDENTIALS_ENCRYPTION_KEY;
    else process.env.MONNIFY_CREDENTIALS_ENCRYPTION_KEY = originalMonnifyKey;
  });

  it("encrypts and decrypts a Nigerian account number without storing plaintext", () => {
    process.env.PAYMENT_CREDENTIALS_ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const accountNumber = "0123456789";
    const ciphertext = encryptPayoutAccountNumber(accountNumber);
    expect(ciphertext).not.toContain(accountNumber);
    expect(decryptPayoutAccountNumber(ciphertext)).toBe(accountNumber);
  });

  it("fails closed when the encryption key is missing", () => {
    delete process.env.PAYMENT_CREDENTIALS_ENCRYPTION_KEY;
    delete process.env.MONNIFY_CREDENTIALS_ENCRYPTION_KEY;
    expect(() => encryptPayoutAccountNumber("0123456789")).toThrow(/encryption key/i);
  });
});
