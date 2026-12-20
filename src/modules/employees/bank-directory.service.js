import axios from "axios";
import AppError from "../../common/errors/AppError.js";

const PAYSTACK_BASE_URL = process.env.PAYSTACK_BASE_URL || "https://api.paystack.co";
const FLUTTERWAVE_BASE_URL = process.env.FLUTTERWAVE_BASE_URL || "https://api.flutterwave.com/v3";
const configured = () => ({ PAYSTACK: Boolean(process.env.PAYSTACK_SECRET_KEY), FLUTTERWAVE: Boolean(process.env.FLUTTERWAVE_SECRET_KEY) });

export const canonicalBankKey = (value) => String(value || "")
  .normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/&/g, " and ")
  .replace(/\b(microfinance|mfb|digital|services|service|limited|ltd|plc|bank|of nigeria|nigeria)\b/g, " ")
  .replace(/[^a-z0-9]/g, "").trim();

const providerRequest = async (provider, method, path, data, params) => {
  const paystack = provider === "PAYSTACK";
  const key = paystack ? process.env.PAYSTACK_SECRET_KEY : process.env.FLUTTERWAVE_SECRET_KEY;
  if (!key) throw new AppError(`${provider} is not configured on the server.`, 503, "BANK_PROVIDER_NOT_CONFIGURED");
  try {
    const response = await axios({ method, url: `${paystack ? PAYSTACK_BASE_URL : FLUTTERWAVE_BASE_URL}${path}`, ...(data ? { data } : {}), ...(params ? { params } : {}), timeout: 15000, headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" } });
    return response.data;
  } catch (error) {
    const message = error?.response?.data?.message;
    throw new AppError(`${provider} request failed${message ? `: ${String(message).slice(0, 180)}` : ". Check provider configuration and try again."}`, 502, "BANK_PROVIDER_REQUEST_FAILED");
  }
};

export const listBankDirectory = async () => {
  const { getBankDirectory } = await import("../payments/bank-directory.service.js");
  const directory = await getBankDirectory();
  return {
    banks: directory.banks.map((bank) => ({
      bankName: bank.name,
      paystackBankCode: bank.paystackBankCode ?? null,
      flutterwaveBankCode: bank.flutterwaveBankCode ?? null,
      providerCodesAvailable: bank.supportedBy ?? [],
    })),
    providers: directory.providers,
    providersAvailable: Object.entries(directory.providers || {}).filter(([, value]) => value.available).map(([key]) => key),
    warnings: Object.values(directory.providers || {}).filter((value) => value.error).map((value) => value.error),
  };
};

export const resolveBankAccount = async ({ provider, accountNumber, bankCode }) => {
  const normalizedProvider = String(provider || "").toUpperCase();
  if (!["PAYSTACK", "FLUTTERWAVE"].includes(normalizedProvider)) throw new AppError("Choose Paystack or Flutterwave to resolve this account.", 400, "INVALID_BANK_PROVIDER");
  const number = String(accountNumber || "").trim();
  if (!/^\d{10}$/.test(number)) throw new AppError("Enter a valid 10-digit Nigerian account number.", 400, "INVALID_ACCOUNT_NUMBER");
  if (!String(bankCode || "").trim()) throw new AppError(`The selected bank is not available through ${normalizedProvider}.`, 400, "BANK_CODE_UNAVAILABLE");
  if (normalizedProvider === "PAYSTACK") {
    const payload = await providerRequest("PAYSTACK", "GET", "/bank/resolve", null, { account_number: number, bank_code: String(bankCode) });
    if (payload?.status !== true || !payload?.data?.account_name) throw new AppError(payload?.message || "Paystack could not verify this account.", 422, "ACCOUNT_RESOLUTION_FAILED");
    return { provider: normalizedProvider, accountName: String(payload.data.account_name).trim(), accountNumber: number, bankCode: String(bankCode), verified: true };
  }
  const payload = await providerRequest("FLUTTERWAVE", "POST", "/accounts/resolve", { account_number: number, account_bank: String(bankCode) });
  if (payload?.status !== "success" || !payload?.data?.account_name) throw new AppError(payload?.message || "Flutterwave could not verify this account.", 422, "ACCOUNT_RESOLUTION_FAILED");
  return { provider: normalizedProvider, accountName: String(payload.data.account_name).trim(), accountNumber: number, bankCode: String(bankCode), verified: true };
};
