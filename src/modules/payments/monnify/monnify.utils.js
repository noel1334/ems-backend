export const canonicalMonnifyBankName = (value) => {
  const raw = String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ");

  // Monnify's published directory contains both "OPAY 3" and
  // "PAYCOM (OPAY)". Treat their labels as the same institution family for
  // matching, but retain every provider code so the live Name Enquiry can
  // identify which exact directory entry works for the beneficiary.
  if (/\bopay\b|\bpaycom\b/.test(raw)) return "opay";

  return raw
    .replace(/\b(limited|ltd|plc|bank|microfinance|mfb|digital|services|service|of nigeria|nigeria)\b/g, " ")
    .replace(/[^a-z0-9]/g, "")
    .trim();
};

export const findMonnifyBanksByName = (banks, bankName, normalizeName = canonicalMonnifyBankName) => {
  const wanted = normalizeName(bankName);
  if (!wanted || !Array.isArray(banks)) return [];
  return banks.filter((bank) => normalizeName(bank?.name) === wanted);
};

export const normalizeMonnifyBanks = (payload) => {
  const rows = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.banks)
      ? payload.banks
      : Array.isArray(payload?.data)
        ? payload.data
        : Array.isArray(payload?.responseBody)
          ? payload.responseBody
          : [];

  const byCode = new Map();
  for (const row of rows) {
    const name = String(row?.name ?? row?.bankName ?? row?.bank_name ?? "").trim();
    const code = String(row?.code ?? row?.bankCode ?? row?.bank_code ?? "").trim();
    if (!name || !/^\d{2,10}$/.test(code)) continue;
    if (!byCode.has(code)) byCode.set(code, { name, code });
  }
  return [...byCode.values()].sort((a, b) => a.name.localeCompare(b.name));
};

export const monnifyFailureMessage = (responseCode, responseMessage) => {
  const code = String(responseCode || "").trim().toUpperCase();
  const providerMessage = String(responseMessage || "").trim();
  if (code === "99") {
    return `Monnify returned code 99 (unexpected processing error)${providerMessage ? `: ${providerMessage}` : "."} Code 99 alone does not confirm that the bank account is invalid. Retry the enquiry once; if it persists, contact Monnify support before changing the employee's details.`;
  }
  if (code === "D03") {
    return `Monnify returned D03 (invalid account details)${providerMessage ? `: ${providerMessage}` : "."} Confirm the account number and the bank selected from Monnify's bank directory.`;
  }
  return providerMessage || `Monnify rejected the request${code ? ` (${code})` : ""}.`;
};

/**
 * Monnify's published bulk-transfer field reference describes a 3-digit
 * destinationBankCode. OPay currently has two directory aliases: OPAY 3
 * (999992) and PAYCOM (OPAY) (305). When both are present, prefer the
 * 3-digit PAYCOM entry for bulk payroll because the longer alias can pass
 * Name Enquiry but be rejected by the bulk processor. For every other bank,
 * retain the directory's exact code so we do not break banks whose Monnify
 * codes are longer than three digits (for example, Moniepoint MFB).
 */
export const findMonnifyBulkBanksByName = (banks, bankName, normalizeName = canonicalMonnifyBankName) => {
  const matches = findMonnifyBanksByName(banks, bankName, normalizeName);
  const threeDigitMatches = matches.filter((bank) => /^\d{3}$/.test(String(bank?.code || '').trim()));
  return matches.length > 1 && threeDigitMatches.length ? threeDigitMatches : matches;
};
