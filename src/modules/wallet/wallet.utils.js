import Decimal from "decimal.js";
import AppError from "../../common/errors/AppError.js";

const money = (value) => new Decimal(value ?? 0).toDecimalPlaces(2);

export const normalizeWalletAccount = (value = "GENERAL") => {
  const account = String(value || "GENERAL").trim().toUpperCase();
  if (!["GENERAL", "PAYSTACK", "MONNIFY"].includes(account)) {
    throw new AppError("Wallet account must be GENERAL, PAYSTACK or MONNIFY", 400, { code: "INVALID_WALLET_ACCOUNT" });
  }
  return account;
};

export const walletLedgerSignedAmount = (entry) => {
  const amount = money(entry.amount);
  if (entry.type === "CREDIT" || entry.type === "REFUND") return amount;
  if (entry.type === "ADJUSTMENT") {
    const direction = String(entry.metadata?.direction || entry.metadata?.adjustmentDirection || "").toUpperCase();
    if (direction === "CREDIT") return amount;
    if (direction === "DEBIT") return amount.negated();
    // Historical adjustments without a direction were treated as debits by the
    // original consistency checker. Keep that interpretation for old records.
    return amount.negated();
  }
  return amount.negated();
};

export const calculateWalletLedgerBalances = (rows) => {
  const balances = { GENERAL: new Decimal(0), PAYSTACK: new Decimal(0), MONNIFY: new Decimal(0) };
  for (const row of rows || []) {
    const account = String(row.account || "GENERAL").toUpperCase();
    if (!(account in balances)) continue;
    balances[account] = balances[account].plus(walletLedgerSignedAmount(row));
  }
  return balances;
};
