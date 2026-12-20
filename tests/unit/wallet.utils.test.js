import { describe, expect, it } from "vitest";
import { calculateWalletLedgerBalances, walletLedgerSignedAmount } from "../../src/modules/wallet/wallet.utils.js";

describe("wallet ledger accounting helpers", () => {
  it("treats credits and refunds as inflows and debits as outflows", () => {
    const balances = calculateWalletLedgerBalances([
      { account: "GENERAL", type: "CREDIT", amount: "100.00" },
      { account: "GENERAL", type: "DEBIT", amount: "25.00" },
      { account: "GENERAL", type: "REFUND", amount: "5.00" },
      { account: "PAYSTACK", type: "ADJUSTMENT", amount: "10.00", metadata: { direction: "CREDIT" } },
      { account: "MONNIFY", type: "ADJUSTMENT", amount: "2.00", metadata: { direction: "DEBIT" } },
    ]);
    expect(balances.GENERAL.toFixed(2)).toBe("80.00");
    expect(balances.PAYSTACK.toFixed(2)).toBe("10.00");
    expect(balances.MONNIFY.toFixed(2)).toBe("-2.00");
  });

  it("keeps legacy adjustments without a direction classified as debits", () => {
    expect(walletLedgerSignedAmount({ type: "ADJUSTMENT", amount: "4.00", metadata: null }).toFixed(2)).toBe("-4.00");
  });

});
