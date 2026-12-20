import axios from "axios";
import AppError from "../../common/errors/AppError.js";
import { mergeProviderBankLists } from "./bank-directory.utils.js";

const CACHE_TTL_MS = 60 * 60 * 1000;
const ERROR_CACHE_TTL_MS = 60 * 1000;
const cache = {
  PAYSTACK: { expiresAt: 0, result: null },
  FLUTTERWAVE: { expiresAt: 0, result: null },
};

const parsePaystackRows = (body) => {
  if (body?.status !== true || !Array.isArray(body?.data)) {
    throw new Error("Unexpected Paystack bank-directory response.");
  }
  const byCode = new Map();
  for (const bank of body.data) {
    const name = String(bank?.name ?? "").trim();
    const code = String(bank?.code ?? "").trim();
    if (!name || !code || bank?.active === false) continue;
    // Paystack can return repeated institution rows/aliases. A provider code is
    // the stable identity; retain one row per code and prefer the active label.
    if (!byCode.has(code)) byCode.set(code, { name, code });
  }
  return [...byCode.values()];
};

const fetchPaystackRows = async () => {
  const secret = process.env.PAYSTACK_SECRET_KEY;
  if (!secret) {
    return { configured: false, available: false, error: "PAYSTACK_SECRET_KEY is not configured on the backend.", banks: [] };
  }

  const baseURL = (process.env.PAYSTACK_BASE_URL || "https://api.paystack.co").replace(/\/$/, "");
  const rows = [];
  // Use Paystack's offset pagination metadata; do not silently truncate large
  // directories at an arbitrary page count. A hard ceiling protects against a
  // malformed provider response/infinite loop while supporting thousands of rows.
  let pageCount = 1;
  for (let page = 1; page <= Math.min(pageCount, 100); page += 1) {
    const response = await axios.get(`${baseURL}/bank`, {
      params: { country: "nigeria", perPage: 100, page },
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      timeout: 15000,
    });
    const pageRows = parsePaystackRows(response.data);
    rows.push(...pageRows);
    const reportedPageCount = Number(response.data?.meta?.pageCount ?? response.data?.meta?.page_count ?? 0);
    if (Number.isFinite(reportedPageCount) && reportedPageCount > 0) pageCount = reportedPageCount;
    else if (pageRows.length >= 100) pageCount = page + 1;
    else pageCount = page;
    if (page >= pageCount || pageRows.length === 0) break;
  }
  const unique = new Map();
  for (const bank of rows) if (!unique.has(String(bank.code))) unique.set(String(bank.code), bank);
  return { configured: true, available: unique.size > 0, error: null, banks: [...unique.values()] };
};

const parseFlutterwaveRows = (body) => {
  if (String(body?.status ?? "").toLowerCase() !== "success") {
    throw new Error("Unexpected Flutterwave bank-directory response.");
  }
  const candidates = body?.data;
  const rows = Array.isArray(candidates) ? candidates : Array.isArray(candidates?.Banks) ? candidates.Banks : [];
  const byInstitution = new Map();
  for (const bank of rows) {
    const type = String(bank?.provider_type ?? bank?.type ?? "").toLowerCase();
    if (type && !/(bank|financial)/.test(type)) continue;
    if (/mobile|wallet|momo/.test(type)) continue;
    const name = String(bank?.name ?? bank?.Name ?? "").trim();
    // `id` is an internal Flutterwave record identifier, NOT a transfer bank code.
    const code = String(bank?.code ?? bank?.Code ?? "").trim();
    if (!name || !code) continue;
    const key = name.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
    if (!byInstitution.has(key)) byInstitution.set(key, { name, code });
  }
  return [...byInstitution.values()];
};

const fetchFlutterwaveRows = async () => {
  const secret = process.env.FLUTTERWAVE_SECRET_KEY;
  if (!secret) {
    return { configured: false, available: false, error: "FLUTTERWAVE_SECRET_KEY is not configured on the backend.", banks: [] };
  }
  const baseURL = (process.env.FLUTTERWAVE_BASE_URL || "https://api.flutterwave.com/v3").replace(/\/$/, "");
  const response = await axios.get(`${baseURL}/banks/NG`, {
    params: { include_provider_type: 1 },
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
    timeout: 15000,
  });
  const banks = parseFlutterwaveRows(response.data);
  return { configured: true, available: banks.length > 0, error: null, banks };
};

const providerNameKey = (value) => String(value ?? "").toLowerCase().normalize("NFKD")
  .replace(/[\u0300-\u036f]/g, "").replace(/&/g, " and ")
  .replace(/\b(the|plc|limited|ltd|nigeria|microfinance|mfb|digital|services|service|bank)\b/g, " ")
  .replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");

const dedupeProviderBanks = (rows = []) => {
  const byInstitution = new Map();
  for (const row of rows) {
    const name = String(row?.name ?? "").trim();
    const code = String(row?.code ?? "").trim();
    const key = providerNameKey(name);
    if (!name || !code || !key) continue;
    if (!byInstitution.has(key)) byInstitution.set(key, { name, code });
  }
  return [...byInstitution.values()].sort((a, b) => a.name.localeCompare(b.name));
};

const loadProvider = async (provider, fetcher) => {
  const current = cache[provider];
  if (current.result && current.expiresAt > Date.now()) return current.result;

  try {
    const result = await fetcher();
    current.result = result;
    current.expiresAt = Date.now() + (result.available ? CACHE_TTL_MS : ERROR_CACHE_TTL_MS);
    return result;
  } catch {
    // Never expose provider request details or credentials to the browser.
    const result = {
      configured: Boolean(provider === "PAYSTACK" ? process.env.PAYSTACK_SECRET_KEY : process.env.FLUTTERWAVE_SECRET_KEY),
      available: false,
      error: `${provider === "PAYSTACK" ? "Paystack" : "Flutterwave"} bank directory could not be loaded. Retry later or check the provider configuration.`,
      banks: [],
    };
    current.result = result;
    current.expiresAt = Date.now() + ERROR_CACHE_TTL_MS;
    return result;
  }
};

export const getBankDirectory = async () => {
  const [paystack, flutterwave] = await Promise.all([
    loadProvider("PAYSTACK", fetchPaystackRows),
    loadProvider("FLUTTERWAVE", fetchFlutterwaveRows),
  ]);
  return {
    country: "NG",
    currency: "NGN",
    banks: mergeProviderBankLists(paystack.banks, flutterwave.banks),
    // Keep the raw provider directories separate. The merged `banks` list is only
    // for canonical bank-name selection; provider selectors must use their own
    // provider's original name/code pairs and must never borrow another code.
    providers: {
      PAYSTACK: {
        configured: paystack.configured,
        available: paystack.available,
        error: paystack.error,
        banks: dedupeProviderBanks(paystack.banks),
      },
      FLUTTERWAVE: {
        configured: flutterwave.configured,
        available: flutterwave.available,
        error: flutterwave.error,
        banks: dedupeProviderBanks(flutterwave.banks),
      },
    },
    cacheTtlSeconds: { success: 3600, unavailable: 60 },
  };
};


/**
 * Validate a selected code against exactly one provider's own current directory.
 * The returned label is informational; codes are never translated between providers.
 */
export const validateProviderBankCode = async (provider, bankCode) => {
  const normalizedProvider = String(provider || "").trim().toUpperCase();
  if (!["PAYSTACK", "FLUTTERWAVE"].includes(normalizedProvider)) {
    throw new AppError("Choose Paystack or Flutterwave for this bank code.", 400, "INVALID_BANK_PROVIDER");
  }
  const code = String(bankCode ?? "").trim();
  if (!code) return null;
  // Provider bank codes are opaque identifiers. Preserve leading zeroes and
  // permit manually supplied alphanumeric identifiers; never translate codes.
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(code)) {
    throw new AppError("Enter a valid provider bank code (1–32 letters, numbers, hyphens or underscores).", 400, { code: "INVALID_PROVIDER_BANK_CODE", details: { provider: normalizedProvider } });
  }
  const directory = await getBankDirectory();
  const providerDirectory = directory.providers?.[normalizedProvider];
  const bank = providerDirectory?.banks?.find((row) => String(row.code) === code);
  // Missing/unavailable directory rows must not block manual codes. The actual
  // provider's resolve/recipient/transfer endpoint remains the authority.
  return {
    provider: normalizedProvider,
    bankName: bank ? String(bank.name) : null,
    bankCode: code,
    directoryVerified: Boolean(bank),
    manuallyEntered: !bank,
  };
};
