import crypto from "node:crypto";
import Decimal from "decimal.js";
import prisma from "../../../config/database.js";
import AppError from "../../../common/errors/AppError.js";
import { encryptMonnifySecret, decryptMonnifySecret } from "./monnify.crypto.js";
import { monnifyEndpoints } from "./monnify.client.js";
import { canonicalMonnifyBankName, findMonnifyBanksByName, findMonnifyBulkBanksByName, normalizeMonnifyBanks } from "./monnify.utils.js";
import { creditWalletInTransaction } from "../../wallet/wallet.service.js";
import { claimPayrollFundingRoute } from "../../payroll/payroll.funding-route.service.js";
import {
  monnifyTransactionFailureReason,
  monnifyTransactionReference,
  monnifyTransactionStatus,
  normalizeMonnifyTransactionMap,
  unwrapMonnifyTransactionRows,
  isMonnifyBatchFullyReconciled,
  getUnresolvedMonnifyReferences,
  areMonnifyBatchTransfersFinal,
  isMonnifySinglePaymentSafeForPendingDisbursement,
  MONNIFY_FINAL_PAID_STATUSES as finalPaidStatuses,
  MONNIFY_FINAL_FAILED_STATUSES as finalFailedStatuses,
} from "./monnify.reconciliation.utils.js";

const OPEN_BATCH_STATUSES = [
  "SUBMITTING",
  "SUBMISSION_UNKNOWN",
  "PENDING",
  "PENDING_AUTHORIZATION",
  "PENDING_BATCH_AUTHORIZATION",
  "OTP_EMAIL_DISPATCH_FAILED",
  "AWAITING_PROCESSING",
  "IN_PROGRESS",
];

const safe = (row) => row
  ? {
      connected: true,
      environment: row.environment,
      sourceAccountNumber: row.sourceAccountNumber,
      isActive: row.isActive,
      lastTestedAt: row.lastTestedAt,
      updatedAt: row.updatedAt,
    }
  : { connected: false };

const normalizeNameTokens = (value) => String(value || "")
  .normalize("NFKD")
  .replace(/[\u0300-\u036f]/g, "")
  .toLowerCase()
  .replace(/[^a-z0-9 ]/g, " ")
  .split(/\s+/)
  .filter((token) => token.length > 1);

const accountNamesCompatible = (savedName, resolvedName) => {
  const saved = [...new Set(normalizeNameTokens(savedName))];
  const resolved = [...new Set(normalizeNameTokens(resolvedName))];
  if (!saved.length || !resolved.length) return false;
  if (saved.join(" ") === resolved.join(" ")) return true;
  if (Math.min(saved.length, resolved.length) < 2) return false;
  const shorter = saved.length <= resolved.length ? saved : resolved;
  const longer = saved.length <= resolved.length ? resolved : saved;
  return shorter.every((token) => longer.includes(token));
};

const mapWithConcurrency = async (items, concurrency, mapper) => {
  const output = new Array(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;
      output[index] = await mapper(items[index], index);
    }
  });
  await Promise.all(workers);
  return output;
};

const requiredConnection = async (companyId) => {
  const row = await prisma.companyMonnifyConnection.findUnique({ where: { companyId } });
  if (!row?.isActive) throw new AppError("Connect this company's Monnify account first.", 409, { code: "MONNIFY_NOT_CONNECTED" });
  return row;
};

const findOpenBatch = (companyId) => prisma.companyMonnifyBatch.findFirst({
  where: { companyId, providerStatus: { in: OPEN_BATCH_STATUSES } },
  select: { id: true, batchReference: true, providerStatus: true, environment: true },
});

const assertBatchEnvironment = (connection, batch) => {
  if (String(connection.environment).toLowerCase() !== String(batch.environment || "sandbox").toLowerCase()) {
    throw new AppError(
      `This batch was created in ${String(batch.environment || "sandbox").toUpperCase()}, but the current company connection is ${String(connection.environment).toUpperCase()}. Restore the matching Monnify environment and credentials before authorizing or refreshing this batch.`,
      409,
      { code: "MONNIFY_BATCH_ENVIRONMENT_MISMATCH" },
    );
  }
};

export async function getConnection(companyId) {
  return safe(await prisma.companyMonnifyConnection.findUnique({ where: { companyId } }));
}

export async function saveConnection(companyId, input) {
  const { apiKey, apiSecret, contractCode, sourceAccountNumber, environment = "sandbox" } = input;
  if (![apiKey, apiSecret, contractCode].every((value) => typeof value === "string" && value.trim()) || !/^\d{10}$/.test(String(sourceAccountNumber || ""))) {
    throw new AppError("API key, API secret, contract code and a 10-digit source account number are required.", 400);
  }
  if (!["sandbox", "live"].includes(environment)) throw new AppError("Environment must be sandbox or live.", 400);

  const existing = await prisma.companyMonnifyConnection.findUnique({ where: { companyId } });
  const openBatch = await findOpenBatch(companyId);
  const pendingCheckout = existing
    ? await prisma.payment.findFirst({
        where: { companyId, provider: "MONNIFY", purpose: "WALLET_FUNDING", status: "PENDING" },
        select: { reference: true },
      })
    : null;
  const connectionChanged = pendingCheckout && existing && (
    decryptMonnifySecret(existing.apiKeyCiphertext) !== apiKey.trim()
    || decryptMonnifySecret(existing.apiSecretCiphertext) !== apiSecret.trim()
    || decryptMonnifySecret(existing.contractCodeCiphertext) !== contractCode.trim()
    || String(existing.sourceAccountNumber) !== String(sourceAccountNumber)
    || String(existing.environment).toLowerCase() !== environment
  );
  if (pendingCheckout && connectionChanged) {
    throw new AppError(`Cannot replace or switch this Monnify connection while wallet checkout ${pendingCheckout.reference} is pending. Verify or cancel that payment first so EMS can authenticate the original transaction.`, 409, { code: "MONNIFY_PENDING_WALLET_CHECKOUT" });
  }
  if (existing && openBatch && String(existing.environment).toLowerCase() !== environment) {
    throw new AppError(
      `Cannot switch Monnify from ${String(existing.environment).toUpperCase()} to ${environment.toUpperCase()} while batch ${openBatch.batchReference} is ${openBatch.providerStatus}. Complete or reconcile that batch first.`,
      409,
      { code: "MONNIFY_ENVIRONMENT_CHANGE_BLOCKED" },
    );
  }

  const data = {
    apiKeyCiphertext: encryptMonnifySecret(apiKey.trim()),
    apiSecretCiphertext: encryptMonnifySecret(apiSecret.trim()),
    contractCodeCiphertext: encryptMonnifySecret(contractCode.trim()),
    sourceAccountNumber,
    environment,
    isActive: true,
  };
  const row = await prisma.companyMonnifyConnection.upsert({ where: { companyId }, create: { companyId, ...data }, update: data });
  return safe(row);
}

export async function removeConnection(companyId) {
  const openBatch = await findOpenBatch(companyId);
  const pendingCheckout = await prisma.payment.findFirst({
    where: { companyId, provider: "MONNIFY", purpose: "WALLET_FUNDING", status: "PENDING" },
    select: { reference: true },
  });
  if (pendingCheckout) {
    throw new AppError(`Cannot disconnect Monnify while wallet checkout ${pendingCheckout.reference} is pending. Verify or cancel that payment first.`, 409, { code: "MONNIFY_PENDING_WALLET_CHECKOUT" });
  }
  if (openBatch) {
    throw new AppError(`Cannot disconnect Monnify while batch ${openBatch.batchReference} is ${openBatch.providerStatus}. Refresh and reconcile it first.`, 409, { code: "MONNIFY_OPEN_BATCH_EXISTS" });
  }
  await prisma.companyMonnifyConnection.deleteMany({ where: { companyId } });
  return { connected: false };
}

export async function testConnection(companyId) {
  const row = await requiredConnection(companyId);
  const balance = await monnifyEndpoints.balance(row, row.sourceAccountNumber);
  await prisma.companyMonnifyConnection.update({ where: { companyId }, data: { lastTestedAt: new Date() } });
  return {
    connected: true,
    environment: row.environment,
    sourceAccountNumber: row.sourceAccountNumber,
    balance,
    note: "This is the Monnify disbursement wallet balance. It is separate from the EMS internal company wallet.",
  };
}

export async function getSettlementStatus(companyId, reference = null) {
  const connection = await requiredConnection(companyId);
  const normalizedReference = reference ? String(reference).trim() : null;
  const [walletPayload, settlementResult] = await Promise.all([
    monnifyEndpoints.balance(connection, connection.sourceAccountNumber),
    normalizedReference
      ? monnifyEndpoints.settlementDetail(connection, normalizedReference)
          .then((payload) => ({ payload, error: null }))
          .catch((error) => ({ payload: null, error }))
      : Promise.resolve({ payload: null, error: null }),
  ]);

  const available = Number(walletPayload?.availableBalance ?? walletPayload?.availableBalanceAmount ?? walletPayload?.balance);
  const ledger = Number(walletPayload?.ledgerBalance ?? walletPayload?.ledgerBalanceAmount ?? available);
  if (!Number.isFinite(available) || available < 0) {
    throw new AppError("Monnify did not return a valid available disbursement wallet balance.", 502, { code: "MONNIFY_BALANCE_INVALID" });
  }

  const checkedAt = new Date();
  await prisma.companyMonnifyConnection.update({
    where: { companyId },
    data: {
      lastTestedAt: checkedAt,
      lastKnownBalance: new Decimal(available).toDecimalPlaces(2),
      lastFundingCheckAt: checkedAt,
      ...(normalizedReference ? { lastSettlementLookupAt: checkedAt } : {}),
    },
  });

  return {
    provider: "MONNIFY",
    connected: true,
    environment: connection.environment,
    currency: String(walletPayload?.currency || "NGN").toUpperCase(),
    sourceAccountNumber: connection.sourceAccountNumber,
    disbursementBalance: available,
    availableDisbursementBalance: available,
    ledgerBalance: Number.isFinite(ledger) ? ledger : null,
    balanceSource: "LIVE_PROVIDER_BALANCE",
    balanceCheckedAt: checkedAt.toISOString(),
    settlementMonitoring: {
      supported: true,
      source: "MONNIFY_SETTLEMENT_DETAIL_API",
      lookupByReferenceOnly: true,
      settlementReference: normalizedReference,
      settlement: settlementResult.payload ? (settlementResult.payload?.responseBody ?? settlementResult.payload) : null,
      checkedAt: normalizedReference ? checkedAt.toISOString() : null,
      warning: settlementResult.error?.message || null,
      lastWebhookSettlement: connection.lastSettlementSnapshot || null,
      lastWebhookSettlementAt: connection.lastSettlementAt?.toISOString?.() || null,
      lastWebhookSettlementDestination: connection.lastSettlementDestination || null,
      note: "Settlement webhook events record whether a collection went to the configured payout wallet or an external bank. The live disbursement-wallet available balance remains authoritative for payroll readiness.",
    },
    manualTopUp: {
      required: available <= 0,
      dashboardUrl: "https://app.monnify.com/",
      settlementDestination: "WALLET",
      expressSettlement: {
        available: true,
        access: "DASHBOARD_ONLY",
        minimumAmount: 5000,
        maximumAmount: null,
        dailyRequestLimit: 3,
        fee: 0,
        destination: "WALLET",
      },
      instructions: "To fund this Monnify disbursement wallet from collections, configure the exact Monnify contract used by this EMS connection with Settlement destination = Wallet (not Bank Account). Eligible collections then settle to the Monnify wallet on the provider settlement cycle. For eligible pending settlements, open the Monnify Dashboard and choose Get Settled Now → Wallet; Express Settlement is Dashboard-only, has a NGN 5,000 minimum and allows up to 3 requests per day. If funds were settled to an external bank account, they will not increase this wallet; use only a separate funding method confirmed by Monnify. EMS cannot trigger Express Settlement through the API or create provider funds.",
    },
    note: "Monnify collection settlements and the disbursement wallet are distinct. The live available wallet balance—not the EMS internal wallet or Monnify ledger balance—is authoritative for payroll readiness.",
  };
}

// Shared method name for the automatic read-only funding monitor and API controller.
export async function getFundingStatus(companyId, reference = null) {
  return getSettlementStatus(companyId, reference);
}

export async function listBanks(companyId) {
  const row = await requiredConnection(companyId);
  const payload = await monnifyEndpoints.banks(row);
  const banks = normalizeMonnifyBanks(payload);
  if (!banks.length) throw new AppError("Monnify returned no supported bank records. Refresh the directory or contact Monnify support.", 502, { code: "MONNIFY_BANK_DIRECTORY_EMPTY" });
  return { environment: row.environment, banks };
}

export async function validateAccount(companyId, accountNumber, bankCode, bankName = null) {
  const number = String(accountNumber || "").trim();
  const code = String(bankCode || "").trim();
  if (!/^\d{10}$/.test(number) || !/^\d{2,10}$/.test(code)) {
    throw new AppError("Enter a 10-digit account number and select a bank from Monnify's bank directory.", 400, { code: "MONNIFY_BENEFICIARY_INPUT_INVALID" });
  }

  const connection = await requiredConnection(companyId);
  const banks = normalizeMonnifyBanks(await monnifyEndpoints.banks(connection));
  const selectedBank = banks.find((bank) => bank.code === code);
  if (!selectedBank) throw new AppError("The selected bank code is not present in the current Monnify bank directory. Reload the bank list and select the bank again.", 400, { code: "MONNIFY_BANK_CODE_NOT_IN_DIRECTORY" });
  if (String(bankName || "").trim() && bankMatchKey(selectedBank.name) !== bankMatchKey(bankName)) {
    throw new AppError(
      `The selected Monnify code belongs to ${selectedBank.name}, not ${String(bankName).trim()}. Select a code from the Monnify directory for the saved bank.`,
      422,
      { code: "MONNIFY_BANK_CODE_BANK_NAME_MISMATCH", details: { selectedBankName: selectedBank.name } },
    );
  }

  const resolved = await monnifyEndpoints.validateAccount(connection, number, selectedBank.code);
  const accountName = String(resolved?.accountName ?? resolved?.account_name ?? resolved?.name ?? "").trim();
  const resolvedNumber = String(resolved?.accountNumber ?? resolved?.account_number ?? number).trim();
  const resolvedCode = String(resolved?.bankCode ?? resolved?.bank_code ?? selectedBank.code).trim();
  if (accountName.length < 2) throw new AppError("Monnify did not return a verified account name. Do not use this account for payroll until it can be verified.", 422, { code: "MONNIFY_ACCOUNT_NAME_MISSING" });
  if (resolvedNumber !== number || resolvedCode !== selectedBank.code) {
    throw new AppError("Monnify's Name Enquiry response did not match the requested account number and bank code. Retry the enquiry before saving this beneficiary.", 422, {
      code: "MONNIFY_BENEFICIARY_RESPONSE_MISMATCH",
      details: { requested: { accountNumber: `••••${number.slice(-4)}`, bankCode: selectedBank.code }, returned: { accountNumber: `••••${resolvedNumber.slice(-4)}`, bankCode: resolvedCode } },
    });
  }

  return {
    verified: true,
    environment: connection.environment,
    bankName: String(resolved?.bankName ?? resolved?.bank_name ?? selectedBank.name),
    bankCode: selectedBank.code,
    accountNumber: resolvedNumber,
    accountName,
  };
}

// Shared employee-profile adapter: always resolves against this tenant's Monnify
// connection and returns a server-generated verification timestamp.
export async function resolveMonnifyAccount(companyId, accountNumber, bankCode, bankName = null) {
  const resolved = await validateAccount(companyId, accountNumber, bankCode, bankName);
  return { ...resolved, verifiedAt: new Date().toISOString() };
}

export async function submitBatch(companyId, payrollPeriodId, userId, input) {
  const connection = await requiredConnection(companyId);
  if (!/^[a-zA-Z0-9_-]{3,80}$/.test(String(payrollPeriodId || ""))) throw new AppError("Invalid payroll period reference.", 400);
  if (!Array.isArray(input?.transactions) || !input.transactions.length || input.transactions.length > 5000) {
    throw new AppError("Provide between 1 and 5,000 salary transactions.", 400);
  }

  const period = await prisma.payrollPeriod.findFirst({ where: { id: payrollPeriodId, companyId, deletedAt: null }, select: { id: true, status: true } });
  if (!period) throw new AppError("Payroll period not found for this company.", 404);
  if (!["FINALIZED", "PARTIALLY_PAID"].includes(period.status)) throw new AppError("Only finalized payroll with outstanding employee payments can be submitted to Monnify.", 409);

  await assertNoUnresolvedMonnifyBatch(prisma, companyId, payrollPeriodId);

  const banks = normalizeMonnifyBanks(await monnifyEndpoints.banks(connection));
  if (!banks.length) throw new AppError("Monnify's bank directory is unavailable. No batch was submitted.", 503, { code: "MONNIFY_BANK_DIRECTORY_UNAVAILABLE" });

  const references = new Set();
  const prepared = input.transactions.map((transaction, index) => {
    const reference = String(transaction.reference || `EMS-${crypto.randomUUID()}`).trim();
    if (references.has(reference)) throw new AppError("Duplicate employee payment reference in batch.", 400);
    references.add(reference);

    const employeeName = String(transaction.employeeName || transaction.employee || `Employee ${index + 1}`).trim();
    const accountNumber = String(transaction.accountNumber || "").trim();
    const accountName = String(transaction.accountName || "").trim();
    const amount = Number(transaction.amount);
    const base = {
      employeeName, accountNumber, savedAccountName: accountName, reference,
      narration: String(transaction.narration || `Salary payment - ${employeeName}`).slice(0, 80),
      amount: Number.isFinite(amount) ? Number(amount.toFixed(2)) : 0,
    };
    if (!/^\d{10}$/.test(accountNumber)) return { ...base, validationError: "The bank account number must contain exactly 10 digits.", validationCode: "MONNIFY_ACCOUNT_NUMBER_INVALID" };
    if (accountName.length < 2) return { ...base, validationError: "The saved bank account name is missing or invalid.", validationCode: "MONNIFY_ACCOUNT_NAME_MISSING" };
    if (!Number.isFinite(amount) || amount <= 0) return { ...base, validationError: "The salary amount must be a positive number.", validationCode: "MONNIFY_SALARY_AMOUNT_INVALID" };
    // Do not trust a stored code here. The same resolver used by payroll preview
    // checks the code against the saved bank name and verifies any aliases live.
    return {
      ...base,
      bankName: String(transaction.bankName || "").trim(),
      bankCode: String(transaction.bankCode || "").trim(),
    };
  });

  // A blocked employee does not cancel other employees. Re-run Name Enquiry for every
  // eligible beneficiary immediately before submission; never trust browser validation.
  const validationResults = await mapWithConcurrency(prepared, 5, async (transaction) => {
    if (transaction.validationError) return transaction;
    try {
      const verified = await verifyMonnifyBeneficiaryBank({
        connection,
        banks,
        bankName: transaction.bankName,
        suppliedBankCode: transaction.bankCode,
        accountNumber: transaction.accountNumber,
        savedAccountName: transaction.savedAccountName,
        bulkTransfer: true,
      });
      return {
        ...transaction,
        bankName: verified.bank.name,
        bankCode: String(verified.bank.code),
        verifiedAccountName: verified.verifiedName,
      };
    } catch (error) {
      return { ...transaction, validationError: String(error?.message || "Monnify could not verify this beneficiary."), validationCode: error?.code || "MONNIFY_VALIDATION_FAILED" };
    }
  });

  const blocked = validationResults.filter((result) => result.validationError);
  const validTransactions = validationResults.filter((result) => !result.validationError);
  const skippedEmployees = blocked.map((result) => ({
    employee: result.employeeName,
    bank: result.bankName || null,
    accountEnding: result.accountNumber ? result.accountNumber.slice(-4) : null,
    code: result.validationCode,
    message: result.validationError,
  }));
  if (!validTransactions.length) {
    throw new AppError("No salary transfer can be submitted because every employee account failed validation. Correct the blocked records and preview again.", 422, {
      code: "MONNIFY_NO_VALID_BENEFICIARIES",
      details: { skippedCount: skippedEmployees.length, skippedEmployees },
    });
  }

  const transactionList = validTransactions.map((transaction) => ({
    amount: transaction.amount,
    reference: transaction.reference,
    narration: transaction.narration,
    destinationBankCode: transaction.bankCode,
    destinationAccountNumber: transaction.accountNumber,
    // The provider's Name Enquiry result is authoritative for the transfer payload.
    destinationAccountName: transaction.verifiedAccountName,
    currency: "NGN",
  }));
  const totalAmount = transactionList.reduce((sum, transaction) => sum + transaction.amount, 0);
  const batchReference = `EMS-${crypto.randomUUID()}`;

  // Persist the submission lock only after every beneficiary passes server-side validation.
  const saved = await prisma.$transaction(async (tx) => {
    await claimPayrollFundingRoute(tx, { companyId, periodId: payrollPeriodId, fundingRoute: "DIRECT_PROVIDER", provider: "MONNIFY" });
    return tx.companyMonnifyBatch.create({
      data: {
        companyId,
        payrollPeriodId,
        batchReference,
        totalAmount,
        totalTransactions: transactionList.length,
        submittedBy: userId,
        providerStatus: "SUBMITTING",
        environment: connection.environment,
      },
    });
  }, { isolationLevel: "Serializable" });

  try {
    const response = await monnifyEndpoints.submitBatch(connection, {
      title: String(input.title || "EMS Salary Payroll").slice(0, 80),
      batchReference,
      narration: String(input.narration || "EMS salary disbursement").slice(0, 80),
      sourceAccountNumber: connection.sourceAccountNumber,
      // Continue lets Monnify process eligible beneficiaries even if a destination
      // becomes invalid between EMS Name Enquiry and provider-side batch validation.
      onValidationFailure: "CONTINUE",
      notificationInterval: 25,
      transactionList,
    });
    const status = String(response.batchStatus || "PENDING_AUTHORIZATION");
    await prisma.companyMonnifyBatch.update({ where: { id: saved.id }, data: { providerStatus: status, providerResponse: {
      ...response,
      _emsSkippedEmployees: skippedEmployees,
      _emsSkippedCount: skippedEmployees.length,
      _emsOnValidationFailure: "CONTINUE",
    } } });
    return {
      id: saved.id,
      batchReference,
      status,
      environment: connection.environment,
      totalAmount,
      totalTransactions: transactionList.length,
      skippedCount: skippedEmployees.length,
      skippedEmployees,
      requiresOtp: status === "PENDING_AUTHORIZATION",
    };
  } catch (error) {
    await prisma.companyMonnifyBatch.update({
      where: { id: saved.id },
      data: { providerStatus: "SUBMISSION_UNKNOWN", providerResponse: { errorCode: error.code || "UPSTREAM_ERROR", message: error.message } },
    });
    throw new AppError("Monnify submission outcome is uncertain. Do not submit this payroll again until the batch reference is checked with Monnify.", 502, { code: "MONNIFY_SUBMISSION_UNKNOWN", details: { batchReference } });
  }
}

const monnifyBankAliases = new Map([
  ["gtbank", "guarantytrust"], ["guarantytrustbank", "guarantytrust"], ["guarantytrust", "guarantytrust"],
  ["firstbank", "firstbank"], ["first", "firstbank"], ["firstbankofnigeria", "firstbank"],
  ["uba", "uba"], ["unitedforafrica", "uba"], ["unitedbankforafrica", "uba"],
  ["fcmb", "fcmb"], ["firstcitymonument", "fcmb"], ["firstcitymonumentbank", "fcmb"],
  ["stanbic", "stanbicibtc"], ["stanbicibtc", "stanbicibtc"],
  ["opay", "opay"], ["opaydigitalservices", "opay"],
  ["moniepoint", "moniepoint"], ["moniepointmfb", "moniepoint"], ["moniepointmicrofinance", "moniepoint"],
  ["kuda", "kuda"], ["kudamfb", "kuda"], ["kudamicrofinance", "kuda"], ["kudamicrofinancebank", "kuda"],
  ["palmpay", "palmpay"], ["palmpaymfb", "palmpay"], ["palmpaymicrofinance", "palmpay"],
]);

const bankMatchKey = (value) => {
  const key = canonicalMonnifyBankName(value);
  return monnifyBankAliases.get(key) || key;
};

/**
 * Resolve and verify the exact Monnify directory code for a beneficiary.
 * A saved code is never trusted only because it exists: when a bank name is
 * present, its directory institution must match that name. If the directory
 * contains multiple aliases (notably OPay), Name Enquiry is tried against each
 * provider-issued code and EMS accepts only an unambiguous successful match.
 */
const verifyMonnifyBeneficiaryBank = async ({ connection, banks, bankName, suppliedBankCode, accountNumber, savedAccountName, bulkTransfer = false }) => {
  const suppliedCode = String(suppliedBankCode || "").trim();
  const normalizedBankName = String(bankName || "").trim();
  if (!normalizedBankName) {
    throw new AppError(
      "The employee's bank name is missing. Update the bank name and choose its entry from the company's Monnify directory before payroll can be submitted.",
      422,
      { code: "MONNIFY_BANK_NAME_MISSING" },
    );
  }
  if (!String(savedAccountName || "").trim()) {
    throw new AppError(
      "The employee's saved bank account name is missing. Verify and save the account name before submitting payroll.",
      422,
      { code: "MONNIFY_ACCOUNT_NAME_MISSING" },
    );
  }
  const matchingBanks = (bulkTransfer
    ? findMonnifyBulkBanksByName(banks, normalizedBankName, bankMatchKey)
    : findMonnifyBanksByName(banks, normalizedBankName, bankMatchKey))
    .filter((bank) => bank && String(bank.code || "").trim());
  const savedCodeBank = suppliedCode
    ? banks.find((bank) => String(bank.code || "").trim() === suppliedCode) || null
    : null;

  const candidates = matchingBanks;
  if (!candidates.length) {
    const institutionMatches = findMonnifyBanksByName(banks, normalizedBankName, bankMatchKey);
    if (bulkTransfer && institutionMatches.length) {
      throw new AppError(
        `Monnify's current directory has no 3-digit bank code for ${normalizedBankName}, which its documented bulk-transfer format requires. This employee must use the verified single-transfer route or Monnify must confirm the supported bulk code.`,
        422,
        { code: "MONNIFY_BULK_BANK_CODE_UNSUPPORTED", details: { bankCodes: institutionMatches.map((bank) => String(bank.code)) } },
      );
    }
    if (savedCodeBank && String(bankName || "").trim()) {
      throw new AppError(
        `The saved Monnify code ${suppliedCode} belongs to ${savedCodeBank.name}, not the employee's saved bank ${String(bankName).trim()}. Select the employee's bank from Monnify's directory and verify it before retrying.`,
        422,
        { code: "MONNIFY_BANK_CODE_BANK_NAME_MISMATCH", details: { suppliedBankCode: suppliedCode, directoryBankName: savedCodeBank.name } },
      );
    }
    throw new AppError(
      `The saved bank name ${String(bankName || "(missing)").trim()} could not be matched to Monnify's current bank directory. Refresh the Monnify bank list and select the exact bank for this employee.`,
      422,
      { code: "MONNIFY_BANK_NOT_MAPPED" },
    );
  }

  // Test the saved code first for a responsive UI, then check the remaining
  // aliases. The code stays a string so leading zeroes are never lost.
  const orderedCandidates = [...candidates].sort((a, b) => {
    if (String(a.code) === suppliedCode) return -1;
    if (String(b.code) === suppliedCode) return 1;
    return String(a.name).localeCompare(String(b.name));
  });
  const verified = [];
  const failures = [];

  for (const bank of orderedCandidates) {
    try {
      const response = await monnifyEndpoints.validateAccount(connection, accountNumber, String(bank.code));
      const verifiedName = String(response?.accountName ?? response?.account_name ?? response?.name ?? "").trim();
      const verifiedNumber = String(response?.accountNumber ?? response?.account_number ?? accountNumber).trim();
      const verifiedCode = String(response?.bankCode ?? response?.bank_code ?? bank.code).trim();
      if (verifiedName.length < 2 || verifiedNumber !== accountNumber || verifiedCode !== String(bank.code)) {
        throw new AppError("Monnify did not return a complete matching beneficiary record for this bank code.", 422, {
          code: "MONNIFY_BENEFICIARY_RESPONSE_MISMATCH",
        });
      }
      if (savedAccountName && !accountNamesCompatible(savedAccountName, verifiedName)) {
        throw new AppError(`The saved account name does not sufficiently match Monnify's verified name (${verifiedName}). Confirm the employee's bank details.`, 422, {
          code: "MONNIFY_ACCOUNT_NAME_MISMATCH",
        });
      }
      verified.push({ bank, verifiedName });
    } catch (error) {
      failures.push(error);
    }
  }

  // When a code was explicitly selected from this company's live Monnify list,
  // prefer it only if it passed Name Enquiry and matches the saved institution.
  const selectedVerified = verified.find((item) => String(item.bank.code) === suppliedCode);
  if (selectedVerified) {
    return { ...selectedVerified, bankCodeRecovered: false };
  }
  if (verified.length === 1) {
    return { ...verified[0], bankCodeRecovered: String(verified[0].bank.code) !== suppliedCode };
  }
  if (verified.length > 1) {
    throw new AppError(
      "More than one Monnify bank-directory entry passed Name Enquiry for this beneficiary. Select the exact bank entry shown in the employee's Monnify bank selector; EMS will not guess between provider codes.",
      422,
      { code: "MONNIFY_BANK_CODE_AMBIGUOUS", details: { matchingDirectoryEntries: verified.map((item) => ({ bankName: item.bank.name, bankCode: item.bank.code })) } },
    );
  }

  const bankCodeFailures = failures.filter((error) => /invalid bank code|unknown destination bank code/i.test(String(error?.message || "")));
  if (bankCodeFailures.length && failures.length === orderedCandidates.length) {
    throw new AppError(
      "Monnify rejected the bank code for this beneficiary. Refresh the company's Monnify bank directory, edit the employee's bank details, select the exact bank entry and verify it before retrying.",
      422,
      { code: "MONNIFY_BANK_CODE_REJECTED", details: { attemptedCodes: orderedCandidates.map((bank) => String(bank.code)) } },
    );
  }
  if (failures.length) throw failures[0];
  throw new AppError("Monnify could not verify this beneficiary against its current bank directory.", 422, { code: "MONNIFY_BANK_VALIDATION_FAILED" });
};

const employeeDisplayName = (employee) => [employee?.firstName, employee?.middleName, employee?.lastName]
  .map((value) => String(value || "").trim()).filter(Boolean).join(" ") || employee?.employeeNumber || "Employee";

const providerErrorCode = (error) => String(
  error?.details?.providerCode || error?.details?.code || error?.code || "MONNIFY_VALIDATION_FAILED",
).toUpperCase();

const payrollSnapshotFingerprint = (rows) => crypto.createHash("sha256").update(JSON.stringify(rows.map((row) => ({
  id: row.id,
  employeeId: row.employeeId,
  amount: String(row.amount),
  status: row.status,
  bankAccountId: row.bankAccount?.id || null,
  bankName: row.bankAccount?.bankName || null,
  accountName: row.bankAccount?.accountName || null,
  accountNumber: row.bankAccount?.accountNumber || null,
  monnifyBankCode: row.bankAccount?.monnifyBankCode || null,
})).sort((a, b) => a.id.localeCompare(b.id)))).digest("hex");

const payrollDisbursementRows = (companyId, periodId) => prisma.payrollDisbursement.findMany({
  // A new bulk attempt may include only unsubmitted rows or rows whose previous
  // Monnify attempt was reconciled to a final failure/expiry. PAID and PROCESSING
  // rows are deliberately excluded so retries can never resend a successful salary.
  where: {
    companyId,
    periodId,
    OR: [
      { status: "PENDING", provider: null },
      { status: "FAILED", provider: "MONNIFY", providerStatus: { in: ["FAILED", "EXPIRED", "REVERSED"] } },
    ],
  },
  include: {
    employee: {
      select: {
        id: true, employeeNumber: true, firstName: true, middleName: true, lastName: true,
        bankAccounts: {
          where: { isActive: true },
          orderBy: [{ isPrimary: "desc" }, { updatedAt: "desc" }],
          take: 1,
        },
      },
    },
  },
  orderBy: [{ createdAt: "asc" }, { id: "asc" }],
});

async function buildPayrollPreview(companyId, periodId) {
  const connection = await requiredConnection(companyId);
  const period = await prisma.payrollPeriod.findFirst({
    where: { id: periodId, companyId, deletedAt: null },
    select: { id: true, name: true, status: true, isActive: true, payDate: true },
  });
  if (!period) throw new AppError("Payroll period not found for this company.", 404);
  if (!["FINALIZED", "PARTIALLY_PAID"].includes(period.status)) throw new AppError("Only finalized payroll with outstanding employee payments can be submitted to Monnify.", 409);
  if (period.isActive === false) throw new AppError("Activate this payroll period before submitting salary payments.", 409);

  const disbursements = await payrollDisbursementRows(companyId, periodId);
  if (!disbursements.length) throw new AppError("There are no pending payroll disbursements. Prepare the payment register first, or reconcile the existing Monnify batch.", 409, { code: "MONNIFY_NO_PENDING_PAYROLL" });

  const [bankPayload, walletBalancePayload] = await Promise.all([
    monnifyEndpoints.banks(connection),
    monnifyEndpoints.balance(connection, connection.sourceAccountNumber).catch(() => null),
  ]);
  const banks = normalizeMonnifyBanks(bankPayload);
  if (!banks.length) throw new AppError("Monnify's supported-bank directory is currently unavailable. No salary payments were submitted.", 503, { code: "MONNIFY_BANK_DIRECTORY_UNAVAILABLE" });
  const availableBalanceValue = walletBalancePayload?.availableBalance ?? walletBalancePayload?.availableBalanceAmount ?? walletBalancePayload?.balance;
  const availableBalance = Number(availableBalanceValue);

  const snapshotRows = disbursements.map((row) => ({ ...row, bankAccount: row.employee?.bankAccounts?.[0] || null }));
  const sourceFingerprint = payrollSnapshotFingerprint(snapshotRows);
  const employees = await mapWithConcurrency(snapshotRows, 4, async (row) => {
    const employeeName = employeeDisplayName(row.employee);
    const bankAccount = row.bankAccount;
    const amount = Number(row.amount);
    const result = {
      disbursementId: row.id,
      employeeId: row.employeeId,
      employeeName,
      employeeNumber: row.employee?.employeeNumber || null,
      retryFromPreviousBatch: row.status === "FAILED" && row.provider === "MONNIFY",
      previousTransferReference: row.status === "FAILED" && row.provider === "MONNIFY" ? row.externalReference || null : null,
      bankName: bankAccount?.bankName || "Not provided",
      accountLast4: bankAccount?.accountNumber ? String(bankAccount.accountNumber).slice(-4) : null,
      amount: Number.isFinite(amount) ? amount : 0,
      status: "BLOCKED",
      validationCode: null,
      message: null,
    };

    if (!bankAccount) return { ...result, message: "No active employee bank account is saved. Add and verify the employee's bank details before payroll submission." };
    const accountNumber = String(bankAccount.accountNumber || "").trim();
    if (!/^\d{10}$/.test(accountNumber)) return { ...result, message: "The saved bank account number must contain exactly 10 digits." };
    if (!String(bankAccount.accountName || "").trim()) return { ...result, message: "The saved bank account name is missing." };
    if (!Number.isFinite(amount) || amount <= 0) return { ...result, message: "The payroll register contains an invalid or non-positive net salary." };

    try {
      const verified = await verifyMonnifyBeneficiaryBank({
        connection,
        banks,
        bankName: bankAccount.bankName,
        suppliedBankCode: bankAccount.monnifyBankCode,
        accountNumber,
        savedAccountName: bankAccount.accountName,
        bulkTransfer: true,
      });
      return {
        ...result,
        bankName: verified.bank.name,
        bankCode: String(verified.bank.code),
        accountName: verified.verifiedName,
        accountNumber,
        bankAccountId: bankAccount.id,
        bankCodeRecovered: verified.bankCodeRecovered,
        status: "VALID",
        message: verified.bankCodeRecovered
          ? `Beneficiary verified. EMS recovered the correct Monnify directory code ${verified.bank.code} from the employee's saved bank name.`
          : "Beneficiary account and bank code verified by Monnify.",
      };
    } catch (error) {
      const code = providerErrorCode(error);
      const retryable = code === "99" || code === "MONNIFY_UPSTREAM_ERROR" || code === "ECONNABORTED";
      return {
        ...result,
        status: retryable ? "RETRY_REQUIRED" : "BLOCKED",
        validationCode: code,
        message: error?.message || "Monnify could not validate this beneficiary. Retry later or contact Monnify support.",
      };
    }
  });

  const valid = employees.filter((employee) => employee.status === "VALID");
  const blockedCount = employees.length - valid.length;
  const validatedSalaryTotal = valid.reduce((sum, employee) => sum + employee.amount, 0);
  // Bind both the database snapshot and the Name-Enquiry outcome. A transient provider
  // response changing between preview and submit must force a new human review.
  const previewFingerprint = crypto.createHash("sha256").update(JSON.stringify({
    sourceFingerprint,
    validations: employees.map((employee) => ({
      disbursementId: employee.disbursementId,
      status: employee.status,
      validationCode: employee.validationCode,
      bankCode: employee.bankCode || null,
      verifiedAccountName: employee.accountName || null,
      amount: employee.amount,
    })).sort((a, b) => a.disbursementId.localeCompare(b.disbursementId)),
  })).digest("hex");
  return {
    period: { id: period.id, name: period.name, payDate: period.payDate },
    environment: connection.environment,
    sourceAccountNumber: connection.sourceAccountNumber,
    totalEmployees: employees.length,
    validCount: valid.length,
    blockedCount,
    retryRequiredCount: employees.filter((employee) => employee.status === "RETRY_REQUIRED").length,
    retryCandidateCount: employees.filter((employee) => employee.retryFromPreviousBatch).length,
    validatedSalaryTotal: Number(validatedSalaryTotal.toFixed(2)),
    requiredProviderBalance: Number(validatedSalaryTotal.toFixed(2)),
    estimatedFeeTotal: null,
    disbursementBalance: Number.isFinite(availableBalance) ? availableBalance : null,
    balanceCheckAvailable: Number.isFinite(availableBalance),
    employees,
    previewFingerprint,
    // This is an internal-only value used by submitPayroll; it is not returned to clients.
    _validTransactions: valid.map((employee) => {
      const source = snapshotRows.find((row) => row.id === employee.disbursementId);
      return {
        disbursementId: employee.disbursementId,
        bankAccountId: employee.bankAccountId,
        employeeId: employee.employeeId,
        employeeName: employee.employeeName,
        amount: Number(employee.amount.toFixed(2)),
        bankName: employee.bankName,
        bankCode: employee.bankCode,
        accountNumber: employee.accountNumber,
        accountName: employee.accountName,
        narration: `Salary - ${employee.employeeName}`.slice(0, 80),
        reference: `EMS-${String(source.id).replace(/[^a-zA-Z0-9]/g, "").slice(0, 24)}-${crypto.randomUUID().slice(0, 8)}`,
      };
    }),
  };
}

export async function previewPayroll(companyId, periodId) {
  const preview = await buildPayrollPreview(companyId, periodId);
  const { _validTransactions, ...publicPreview } = preview;
  return publicPreview;
}

// Only provider responses that are documented as hard validation/authorization
// failures unlock a batch-level single-transfer fallback. D05/D07 duplicate
// references/requests and code 99 remain ambiguous until a status lookup resolves them.
const DEFINITIVE_MONNIFY_REJECTION_CODES = new Set(["D03", "D04", "D06"]);
const SINGLE_FALLBACK_REJECTION_CODES = new Set(["D03", "D04"]);
const isDefinitiveMonnifyRejection = (error) => {
  const details = error?.details || {};
  const code = String(details.providerCode || error?.code || "").toUpperCase();
  return details.provider === "MONNIFY"
    && details.providerResponse?.requestSuccessful === false
    && DEFINITIVE_MONNIFY_REJECTION_CODES.has(code);
};

const monnifyFailureDiagnostic = (error) => {
  const details = error?.details && typeof error.details === "object" ? error.details : {};
  const providerCode = String(details.providerCode || error?.code || "MONNIFY_UPSTREAM_ERROR").slice(0, 80);
  const providerMessage = String(details.providerMessage || error?.message || "Monnify request failed").slice(0, 400);
  return {
    providerCode,
    providerMessage,
    httpStatus: Number.isInteger(error?.statusCode) ? error.statusCode : null,
    request: details.request && typeof details.request === "object"
      ? { method: String(details.request.method || "").slice(0, 12), path: String(details.request.path || "").slice(0, 180) }
      : null,
    providerResponse: details.providerResponse && typeof details.providerResponse === "object"
      ? {
          requestSuccessful: details.providerResponse.requestSuccessful ?? null,
          responseCode: details.providerResponse.responseCode ? String(details.providerResponse.responseCode).slice(0, 80) : null,
          responseMessage: details.providerResponse.responseMessage ? String(details.providerResponse.responseMessage).slice(0, 400) : null,
        }
      : null,
  };
};

const logMonnifyEvent = (event, fields = {}) => {
  // Provider credentials, full payloads, source account numbers and beneficiary data
  // must never be written to application logs.
  console.error(JSON.stringify({ event, ...fields }));
};

/**
 * A payroll period may receive another Monnify batch only after every transfer
 * in every prior batch is final, or Monnify explicitly rejected the original
 * submission before accepting it. A failed GET/status lookup is never proof
 * that the original payout was rejected.
 */
const assertNoUnresolvedMonnifyBatch = async (tx, companyId, periodId) => {
  const priorBatches = await tx.companyMonnifyBatch.findMany({
    where: { companyId, payrollPeriodId: periodId },
    orderBy: { createdAt: "desc" },
    select: { id: true, batchReference: true, providerStatus: true, providerResponse: true, totalTransactions: true },
  });

  for (const prior of priorBatches) {
    const priorStatus = String(prior.providerStatus || "").toUpperCase();
    if (["SUBMITTING", "SUBMISSION_UNKNOWN"].includes(priorStatus)) {
      throw new AppError(
        `Payroll already has a Monnify batch ${prior.batchReference} whose provider submission outcome is not confirmed (${priorStatus}). Reconcile that exact reference before any retry.`,
        409,
        { code: "MONNIFY_BATCH_SUBMISSION_UNRESOLVED", details: { batchId: prior.id, batchReference: prior.batchReference, providerStatus: priorStatus } },
      );
    }
    const priorError = prior.providerResponse?.error || {};
    const priorProviderCode = String(priorError.providerCode || "").toUpperCase();
    const explicitlyRejectedByPost = priorStatus === "SUBMISSION_REJECTED"
      && priorError.providerResponse?.requestSuccessful === false
      && DEFINITIVE_MONNIFY_REJECTION_CODES.has(priorProviderCode);
    if (explicitlyRejectedByPost) continue;

    const mappedIds = [...new Set(Object.values(normalizeMonnifyTransactionMap(prior.providerResponse))
      .filter((id) => typeof id === "string" && id.length > 0))];
    const mappedRows = mappedIds.length ? await tx.payrollDisbursement.findMany({
      where: { companyId, periodId, id: { in: mappedIds } },
      select: { id: true, status: true },
    }) : [];
    const everySubmittedTransferIsFinal = areMonnifyBatchTransfersFinal(
      prior.totalTransactions,
      mappedIds,
      mappedRows,
    );

    if (!everySubmittedTransferIsFinal) {
      throw new AppError(
        `Payroll already has Monnify batch ${prior.batchReference} (${prior.providerStatus}). Reconcile its original employee references before submitting another batch. A status-lookup error is not proof that the previous payment failed.`,
        409,
        { code: "MONNIFY_DUPLICATE_PAYROLL_BATCH", details: { batchId: prior.id, batchReference: prior.batchReference, providerStatus: prior.providerStatus } },
      );
    }
  }
};

export async function submitPayroll(companyId, periodId, userId, previewFingerprint, requestId = null) {
  const fingerprint = String(previewFingerprint || "").trim();
  if (!/^[a-f0-9]{64}$/i.test(fingerprint)) throw new AppError("Run a fresh Monnify payroll preview before submitting.", 400, { code: "MONNIFY_PREVIEW_REQUIRED" });

  console.info(JSON.stringify({ event: "monnify_payroll_batch_submit_started", requestId, periodId }));
  let preview;
  try {
    preview = await buildPayrollPreview(companyId, periodId);
  } catch (error) {
    logMonnifyEvent("monnify_payroll_batch_pre_submit_failed", {
      requestId,
      periodId,
      errorName: String(error?.name || "Error").slice(0, 80),
      errorCode: String(error?.code || error?.details?.providerCode || "PRE_SUBMIT_ERROR").slice(0, 80),
      errorMessage: String(error?.message || "Pre-submit validation failed").slice(0, 400),
    });
    throw error;
  }
  if (preview.previewFingerprint !== fingerprint) {
    throw new AppError("Payroll or employee bank details changed after preview. Run Preview & validate again before submitting.", 409, { code: "MONNIFY_PREVIEW_STALE" });
  }
  const transactions = preview._validTransactions;
  if (!preview.balanceCheckAvailable) throw new AppError("EMS could not read the company's Monnify disbursement balance. Test the connection and refresh the preview before submitting any salaries.", 502, { code: "MONNIFY_BALANCE_UNAVAILABLE" });
  if (preview.disbursementBalance < preview.validatedSalaryTotal) throw new AppError(`The Monnify disbursement wallet balance (${preview.disbursementBalance.toLocaleString("en-NG", { style: "currency", currency: "NGN" })}) is below the validated salary total (${preview.validatedSalaryTotal.toLocaleString("en-NG", { style: "currency", currency: "NGN" })}). Fund the company's Monnify wallet and preview again.`, 409, { code: "MONNIFY_INSUFFICIENT_BALANCE", details: { availableBalance: preview.disbursementBalance, requiredAmount: preview.validatedSalaryTotal } });
  if (transactions.length > 5000) throw new AppError("Monnify bulk payroll batches support a maximum of 5,000 employees. Split this payroll into separate approved batches.", 400, { code: "MONNIFY_BATCH_LIMIT_EXCEEDED" });
  if (!transactions.length) throw new AppError("No employees passed Monnify validation. Nothing was submitted.", 422, { code: "MONNIFY_NO_VALID_BENEFICIARIES", details: { employees: preview.employees } });

  let connection;
  let otherProviderBatch;
  const batchReference = `EMS-${crypto.randomUUID()}`;
  const transactionMap = Object.fromEntries(transactions.map((transaction) => [transaction.reference, transaction.disbursementId]));
  const totalAmount = transactions.reduce((sum, transaction) => sum + transaction.amount, 0);
  let savedBatch;
  try {
    connection = await requiredConnection(companyId);
    otherProviderBatch = await prisma.companyPaystackBatch.findFirst({
      where: { companyId, payrollPeriodId: periodId },
      select: { batchReference: true, providerStatus: true },
    });
    if (otherProviderBatch) throw new AppError(`This payroll period already has a Paystack batch (${otherProviderBatch.batchReference}, ${otherProviderBatch.providerStatus}). Reconcile that batch before switching providers. Only one provider route may pay a payroll period.`, 409, { code: "PAYROLL_PROVIDER_ROUTE_CONFLICT", details: { provider: "PAYSTACK_COMPANY", batchReference: otherProviderBatch.batchReference, status: otherProviderBatch.providerStatus } });
    savedBatch = await prisma.$transaction(async (tx) => {
    await assertNoUnresolvedMonnifyBatch(tx, companyId, periodId);
    await claimPayrollFundingRoute(tx, { companyId, periodId, fundingRoute: "DIRECT_PROVIDER", provider: "MONNIFY" });
    const paystackBatch = await tx.companyPaystackBatch.findFirst({ where: { companyId, payrollPeriodId: periodId }, select: { batchReference: true, providerStatus: true } });
    if (paystackBatch) throw new AppError(`This payroll period already has a Paystack batch (${paystackBatch.batchReference}, ${paystackBatch.providerStatus}). Reconcile it before switching providers.`, 409, { code: "PAYROLL_PROVIDER_ROUTE_CONFLICT" });
    return tx.companyMonnifyBatch.create({
      data: {
        companyId,
        payrollPeriodId: periodId,
        batchReference,
        totalAmount: Number(totalAmount.toFixed(2)),
        totalTransactions: transactions.length,
        submittedBy: userId,
        providerStatus: "SUBMITTING",
        environment: connection.environment,
        providerResponse: { _emsTransactionMap: transactionMap },
      },
    });
    }, { isolationLevel: "Serializable" });
  } catch (error) {
    if (!(error instanceof AppError)) {
      logMonnifyEvent("monnify_payroll_batch_setup_failed", {
        requestId, periodId, batchReference,
        errorName: String(error?.name || "Error").slice(0, 80),
        errorCode: String(error?.code || "DATABASE_OR_SETUP_ERROR").slice(0, 80),
        errorMessage: String(error?.message || "Could not reserve the payroll funding route").slice(0, 400),
      });
    }
    throw error;
  }

  // Keep the provider call separate from EMS persistence. A failure in Monnify's
  // response is not the same as a database failure after Monnify accepted the batch.
  let response;
  try {
    response = await monnifyEndpoints.submitBatch(connection, {
      title: `EMS Salary - ${preview.period.name}`.slice(0, 80),
      batchReference,
      narration: `EMS payroll ${preview.period.name}`.slice(0, 80),
      sourceAccountNumber: connection.sourceAccountNumber,
      onValidationFailure: "CONTINUE",
      notificationInterval: 25,
      transactionList: transactions.map((transaction) => ({
        amount: transaction.amount,
        reference: transaction.reference,
        narration: transaction.narration,
        destinationBankCode: transaction.bankCode,
        destinationAccountNumber: transaction.accountNumber,
        destinationAccountName: transaction.accountName,
        currency: "NGN",
      })),
    });
  } catch (error) {
    const diagnostic = monnifyFailureDiagnostic(error);
    const explicitMonnifyRejection = isDefinitiveMonnifyRejection(error);
    const failedStatus = explicitMonnifyRejection ? "SUBMISSION_REJECTED" : "SUBMISSION_UNKNOWN";
    logMonnifyEvent("monnify_payroll_batch_provider_submission_failed", {
      requestId,
      periodId,
      batchReference,
      environment: connection.environment,
      providerStatus: failedStatus,
      ...diagnostic,
    });
    try {
      await prisma.companyMonnifyBatch.update({
        where: { id: savedBatch.id },
        data: {
          providerStatus: failedStatus,
          providerResponse: {
            error: diagnostic,
            _emsTransactionMap: transactionMap,
            singleFallbackAllowed: explicitMonnifyRejection && SINGLE_FALLBACK_REJECTION_CODES.has(diagnostic.providerCode),
          },
        },
      });
    } catch (saveError) {
      logMonnifyEvent("monnify_payroll_batch_failure_state_persist_failed", {
        requestId,
        batchReference,
        errorName: String(saveError?.name || "Error").slice(0, 80),
        errorCode: String(saveError?.code || "DATABASE_ERROR").slice(0, 80),
        errorMessage: String(saveError?.message || "Could not save batch failure state").slice(0, 350),
      });
    }
    if (explicitMonnifyRejection) {
      throw new AppError(
        `Monnify rejected the salary batch (${diagnostic.providerCode}): ${diagnostic.providerMessage}. No OTP can be issued for a batch Monnify did not accept. The batch is marked as rejected; use the individual Monnify transfer action for each pending employee after confirming this batch is absent from the Monnify portal.`,
        422,
        { code: "MONNIFY_BATCH_REJECTED", details: { batchReference, providerCode: diagnostic.providerCode, providerMessage: diagnostic.providerMessage, request: diagnostic.request } },
      );
    }
    throw new AppError(
      `EMS could not confirm whether Monnify accepted batch ${batchReference}. Do not retry or pay these salaries individually yet. Check this exact reference in Monnify and use Refresh & reconcile first. Provider response: ${diagnostic.providerMessage}`,
      502,
      { code: "MONNIFY_SUBMISSION_UNKNOWN", details: { batchReference, providerCode: diagnostic.providerCode, providerMessage: diagnostic.providerMessage, request: diagnostic.request } },
    );
  }

  const status = String(response.batchStatus || "PENDING_AUTHORIZATION").toUpperCase();
  try {
    await prisma.$transaction(async (tx) => {
      await tx.companyMonnifyBatch.update({
        where: { id: savedBatch.id },
        data: { providerStatus: status, providerResponse: { response, _emsTransactionMap: transactionMap } },
      });
      for (const transaction of transactions) {
        const existing = await tx.payrollDisbursement.findFirst({
          where: { id: transaction.disbursementId, companyId, periodId },
          select: { id: true, status: true, provider: true, providerStatus: true, providerTransferId: true, externalReference: true, providerResponse: true, failureReason: true },
        });
        const isNewPending = existing?.status === "PENDING" && existing?.provider == null;
        const isConfirmedMonnifyFailure = existing?.status === "FAILED"
          && existing?.provider === "MONNIFY"
          && ["FAILED", "EXPIRED", "REVERSED"].includes(String(existing?.providerStatus || "").toUpperCase());
        if (!isNewPending && !isConfirmedMonnifyFailure) {
          throw new AppError(
            "A payroll employee changed after batch preview. The batch cannot attach a transfer to a paid, processing or unresolved employee. Reconcile and preview again.",
            409,
            { code: "MONNIFY_BATCH_ROW_NOT_RETRYABLE", details: { disbursementId: transaction.disbursementId, status: existing?.status || null, providerStatus: existing?.providerStatus || null } },
          );
        }
        const oldResponse = existing?.providerResponse && typeof existing.providerResponse === "object" ? existing.providerResponse : {};
        const priorAttempts = Array.isArray(oldResponse.previousAttempts) ? oldResponse.previousAttempts : [];
        const previousAttempt = isConfirmedMonnifyFailure && (existing.externalReference || existing.providerTransferId) ? {
          provider: "MONNIFY",
          batchReference: existing.providerTransferId || null,
          transferReference: existing.externalReference || null,
          status: existing.status,
          providerStatus: existing.providerStatus,
          failureReason: existing.failureReason || null,
          providerResponse: oldResponse,
          recordedAt: new Date().toISOString(),
        } : null;
        const updated = await tx.payrollDisbursement.updateMany({
          where: {
            id: transaction.disbursementId,
            companyId,
            periodId,
            OR: [
              { status: "PENDING", provider: null },
              { status: "FAILED", provider: "MONNIFY", providerStatus: { in: ["FAILED", "EXPIRED", "REVERSED"] } },
            ],
          },
          data: {
            status: "PROCESSING",
            fundingRoute: "DIRECT_PROVIDER",
            method: "MONNIFY_BULK_TRANSFER",
            provider: "MONNIFY",
            providerTransferId: batchReference,
            providerStatus: status,
            externalReference: transaction.reference,
            providerResponse: {
              batchReference,
              status,
              environment: connection.environment,
              retryAttempt: Boolean(previousAttempt),
              previousAttempts: previousAttempt ? [...priorAttempts, previousAttempt].slice(-20) : priorAttempts,
            },
            failureReason: null,
          },
        });
        if (updated.count !== 1) {
          throw new AppError("A payroll employee was claimed by another payment operation. Stop and reconcile the current batch before continuing.", 409, { code: "MONNIFY_BATCH_ROW_ALREADY_CLAIMED", details: { disbursementId: transaction.disbursementId } });
        }
      }
      await Promise.all(transactions.filter((transaction) => transaction.bankAccountId).map((transaction) => tx.employeeBankAccount.updateMany({
        where: { id: transaction.bankAccountId },
        data: { monnifyBankCode: transaction.bankCode, monnifyVerifiedAt: new Date(), accountName: transaction.accountName },
      })));
    });
  } catch (error) {
    const databaseDiagnostic = {
      errorName: String(error?.name || "Error").slice(0, 80),
      errorCode: String(error?.code || "DATABASE_ERROR").slice(0, 80),
      errorMessage: String(error?.message || "EMS failed to save the accepted Monnify batch").slice(0, 400),
    };
    logMonnifyEvent("monnify_batch_accepted_ems_persistence_failed", {
      requestId, periodId, batchReference, environment: connection.environment, providerStatus: status, ...databaseDiagnostic,
    });
    await prisma.companyMonnifyBatch.update({
      where: { id: savedBatch.id },
      data: { providerStatus: "SUBMISSION_UNKNOWN", providerResponse: { response, _emsTransactionMap: transactionMap, _emsPersistenceError: databaseDiagnostic } },
    }).catch((saveError) => logMonnifyEvent("monnify_batch_accepted_recovery_record_failed", {
      requestId, batchReference, errorCode: String(saveError?.code || "DATABASE_ERROR").slice(0, 80),
      errorMessage: String(saveError?.message || "Recovery record could not be saved").slice(0, 300),
    }));
    throw new AppError(
      `Monnify accepted batch ${batchReference}, but EMS could not finish saving its payroll records. Do not submit these salaries again. Refresh & reconcile this batch to recover its status.`,
      502,
      { code: "MONNIFY_BATCH_ACCEPTED_PERSISTENCE_FAILED", details: { batchReference, providerStatus: status } },
    );
  }
  console.info(JSON.stringify({ event: "monnify_payroll_batch_accepted", requestId, periodId, batchReference, environment: connection.environment, providerStatus: status, transactionCount: transactions.length }));
  return {
    id: savedBatch.id,
    batchReference,
    status,
    environment: connection.environment,
    totalAmount: Number(totalAmount.toFixed(2)),
    totalTransactions: transactions.length,
    requiresOtp: ["PENDING_AUTHORIZATION", "PENDING_BATCH_AUTHORIZATION"].includes(status),
    note: "Only employees who passed server-side Monnify validation were submitted. Blocked employees remain pending in the payroll register.",
  };
}

const unwrapMonnifyRows = (payload) => unwrapMonnifyTransactionRows(payload);
const transactionReferenceOf = (row) => monnifyTransactionReference(row);
const transactionStatusOf = (row) => monnifyTransactionStatus(row);

export async function refreshPayrollBatch(companyId, batchId) {
  const batch = await prisma.companyMonnifyBatch.findFirst({ where: { id: batchId, companyId } });
  if (!batch) throw new AppError("Monnify payroll batch not found.", 404);
  const connection = await requiredConnection(companyId);
  assertBatchEnvironment(connection, batch);

  const storedMap = normalizeMonnifyTransactionMap(batch.providerResponse);
  const mappedRows = Object.entries(storedMap).filter(([reference, disbursementId]) =>
    typeof reference === "string" && typeof disbursementId === "string");
  const mappedDisbursementIds = [...new Set(mappedRows.map(([, disbursementId]) => disbursementId))];
  if (mappedDisbursementIds.length) {
    const laterAttempt = await prisma.payrollDisbursement.findFirst({
      where: { companyId, id: { in: mappedDisbursementIds }, provider: "MONNIFY", providerTransferId: { not: batch.batchReference } },
      select: { id: true, providerTransferId: true },
    });
    if (laterAttempt) {
      const priorReconciliation = batch.providerResponse?.reconciliation;
      if (priorReconciliation?.fullyReconciled === true) {
        return {
          batchReference: batch.batchReference,
          environment: batch.environment,
          status: batch.providerStatus,
          reconciledTransactions: Number(priorReconciliation.reconciledTransactions || batch.totalTransactions || 0),
          pendingTransactions: 0,
          historicalBatch: true,
          note: "This batch was fully reconciled before a later retry. Its historical references are preserved; refresh the newest batch to inspect the current employee payment attempt.",
        };
      }
      throw new AppError("This batch contains employee records that have since moved to a newer Monnify retry. Its previous attempt cannot overwrite the current payment state. Reconcile the newest batch instead.", 409, { code: "MONNIFY_HISTORICAL_BATCH_REFRESH_BLOCKED", details: { batchReference: batch.batchReference, currentBatchReference: laterAttempt.providerTransferId } });
    }
  }

  // Batch-summary lookup is useful, but it is not the source of truth for each
  // beneficiary. Do not abort reconciliation when this read-only endpoint fails:
  // Monnify documents that an OTP-authorized batch can remain AWAITING_PROCESSING
  // while individual transfers already have final statuses.
  let summary = null;
  let summaryLookupWarning = null;
  let summaryLookupDiagnostic = null;
  try {
    summary = await monnifyEndpoints.batchStatus(connection, batch.batchReference);
  } catch (error) {
    summaryLookupWarning = String(error?.details?.providerMessage || error?.message || "Could not retrieve the Monnify batch summary.").slice(0, 350);
    summaryLookupDiagnostic = {
      providerCode: String(error?.details?.providerCode || error?.code || "MONNIFY_BATCH_SUMMARY_LOOKUP_FAILED").slice(0, 80),
      request: error?.details?.request || null,
    };
    logMonnifyEvent("monnify_payroll_batch_summary_lookup_failed_continuing_reconciliation", {
      batchId: batch.id,
      batchReference: batch.batchReference,
      environment: batch.environment,
      ...summaryLookupDiagnostic,
      providerMessage: summaryLookupWarning,
    });
  }

  const summaryStatus = String(summary?.batchStatus || summary?.status || batch.providerStatus || "SUBMISSION_UNKNOWN").trim().toUpperCase();
  await prisma.$transaction(async (tx) => {
    await tx.companyMonnifyBatch.update({
      where: { id: batch.id },
      data: {
        ...(summary ? { providerStatus: summaryStatus } : {}),
        providerResponse: {
          ...(batch.providerResponse && typeof batch.providerResponse === "object" ? batch.providerResponse : {}),
          ...(summary ? { summary } : {}),
          ...(summaryLookupWarning ? { summaryLookupWarning, summaryLookupDiagnostic } : {}),
          _emsTransactionMap: storedMap,
        },
        lastCheckedAt: new Date(),
      },
    });
    // Recover accepted batches whose response was saved before employee rows
    // were linked to Monnify (for example, an EMS persistence interruption).
    for (const [reference, disbursementId] of mappedRows) {
      await tx.payrollDisbursement.updateMany({
        where: { id: disbursementId, companyId, periodId: batch.payrollPeriodId, status: "PENDING", provider: null },
        data: {
          status: "PROCESSING",
          fundingRoute: "DIRECT_PROVIDER",
          method: "MONNIFY_BULK_TRANSFER",
          provider: "MONNIFY",
          providerTransferId: batch.batchReference,
          providerStatus: summaryStatus,
          externalReference: reference,
          providerResponse: { batchReference: batch.batchReference, status: summaryStatus, environment: batch.environment, recoveredByReconciliation: true },
          failureReason: null,
        },
      });
    }
  });

  let transactionPayload = null;
  let transactionHistoryWarning = null;
  try {
    transactionPayload = await monnifyEndpoints.batchTransactions(connection, batch.batchReference);
  } catch (error) {
    transactionHistoryWarning = String(error?.details?.providerMessage || error?.message || "Could not retrieve batch transaction history.").slice(0, 350);
    logMonnifyEvent("monnify_batch_status_transaction_history_failed_continuing_individual_reconciliation", {
      batchId: batch.id,
      batchReference: batch.batchReference,
      environment: batch.environment,
      providerCode: String(error?.details?.providerCode || error?.code || "MONNIFY_HISTORY_LOOKUP_FAILED").slice(0, 80),
      providerMessage: transactionHistoryWarning,
      request: error?.details?.request || null,
    });
  }

  const transactionRows = unwrapMonnifyRows(transactionPayload);
  const updatesByDisbursement = new Map();
  const makeTransactionUpdate = (transaction, reference, disbursementId, status) => {
    if (!disbursementId || !status) return;
    const failed = finalFailedStatuses.has(status);
    const paid = finalPaidStatuses.has(status);
    const data = {
      providerStatus: status,
      providerResponse: transaction,
      failureReason: failed ? (monnifyTransactionFailureReason(transaction, status) || `Monnify transfer status: ${status}`) : null,
    };
    if (paid) {
      data.status = "PAID";
      data.paidAt = new Date();
      data.verifiedAt = new Date();
    } else if (failed) {
      data.status = "FAILED";
      data.paidAt = null;
    } else {
      data.status = "PROCESSING";
    }
    updatesByDisbursement.set(disbursementId, { disbursementId, reference, data });
  };

  for (const transaction of transactionRows) {
    const reference = transactionReferenceOf(transaction);
    const disbursementId = storedMap[reference];
    const status = transactionStatusOf(transaction);
    if (disbursementId && status) makeTransactionUpdate(transaction, reference, disbursementId, status);
  }

  if (mappedRows.length && !transactionRows.length && !transactionHistoryWarning) {
    transactionHistoryWarning = "Monnify returned no transaction rows for this batch; EMS is checking each original employee reference.";
  }

  // Always check unresolved original references, even when the batch summary is
  // AWAITING_PROCESSING or its lookup failed. The single-transfer summary API is
  // read-only and Monnify documents it for individual transactions in a batch.
  const unmatched = getUnresolvedMonnifyReferences(mappedRows, updatesByDisbursement);
  let individualStatusLookupCount = 0;
  let individualStatusLookupFailureCount = 0;
  if (unmatched.length) {
    const individualResults = await mapWithConcurrency(unmatched, 4, async ([reference, disbursementId]) => {
      try {
        const response = await monnifyEndpoints.singleStatus(connection, reference);
        const status = transactionStatusOf(response);
        return status ? { reference, disbursementId, response, status } : null;
      } catch (error) {
        const providerCode = String(error?.details?.providerCode || error?.code || "").toUpperCase();
        if (summaryStatus === "EXPIRED" && providerCode === "D02") {
          return { reference, disbursementId, response: { reference, status: "EXPIRED", notFoundAfterExpiredBatch: true }, status: "EXPIRED" };
        }
        individualStatusLookupFailureCount += 1;
        logMonnifyEvent("monnify_payroll_individual_reference_reconcile_failed", {
          batchId: batch.id,
          batchReference: batch.batchReference,
          reference,
          providerCode: String(error?.details?.providerCode || error?.code || "STATUS_LOOKUP_FAILED").slice(0, 80),
          providerMessage: String(error?.details?.providerMessage || error?.message || "Could not verify original transfer reference").slice(0, 250),
          request: error?.details?.request || null,
        });
        return null;
      }
    });
    for (const result of individualResults) {
      if (result) {
        individualStatusLookupCount += 1;
        makeTransactionUpdate(result.response, result.reference, result.disbursementId, result.status);
      }
    }
  }

  // A batch-level failure may mark rows failed only when the provider summary
  // itself confirms failure and no individual evidence contradicts it.
  if (!updatesByDisbursement.size && summary && !transactionHistoryWarning
      && ["FAILED", "FAILED_ON_ACCOUNTS_VALIDATION"].includes(summaryStatus)) {
    for (const [reference, disbursementId] of mappedRows) {
      updatesByDisbursement.set(disbursementId, {
        disbursementId,
        reference,
        data: {
          status: "FAILED",
          providerStatus: summaryStatus,
          failureReason: String(summary?.responseMessage || `Monnify batch failed: ${summaryStatus}`).slice(0, 500),
          paidAt: null,
        },
      });
    }
  }

  const updates = [...updatesByDisbursement.values()];
  let persistedBatchStatus = summaryStatus;
  let reconciledTransactions = 0;
  let pendingTransactions = Number(batch.totalTransactions || 0);
  await prisma.$transaction(async (tx) => {
    for (const update of updates) {
      const payout = await tx.payrollDisbursement.findFirst({
        where: { id: update.disbursementId, companyId, provider: "MONNIFY" },
        select: { id: true, amount: true, status: true, provider: true, providerStatus: true, providerTransferId: true, externalReference: true, providerResponse: true },
      });
      const isCurrentBatchAttempt = payout?.providerTransferId === batch.batchReference
        && payout?.externalReference === update.reference;
      // If Monnify accepted a retry but EMS failed while persisting the new batch,
      // rows may still point at the older, definitively failed attempt. Only recover
      // these rows when reconciling the exact SUBMISSION_UNKNOWN batch and when the
      // provider has now returned a status for its immutable new reference.
      const isRecoveringAcceptedRetry = String(batch.providerStatus || "").toUpperCase() === "SUBMISSION_UNKNOWN"
        && payout?.status === "FAILED"
        && payout?.provider === "MONNIFY"
        && finalFailedStatuses.has(String(payout?.providerStatus || "").toUpperCase())
        && Boolean(payout?.providerTransferId)
        && payout?.providerTransferId !== batch.batchReference
        && Boolean(update.reference);
      if (isCurrentBatchAttempt || isRecoveringAcceptedRetry) {
        let persistedData = update.data;
        if (isRecoveringAcceptedRetry) {
          const oldResponse = payout.providerResponse && typeof payout.providerResponse === "object" ? payout.providerResponse : {};
          const previousAttempts = Array.isArray(oldResponse.previousAttempts) ? oldResponse.previousAttempts : [];
          const previousAttempt = {
            provider: "MONNIFY",
            providerTransferId: payout.providerTransferId,
            externalReference: payout.externalReference || null,
            providerStatus: payout.providerStatus || "FAILED",
            status: payout.status,
            recoveredAt: new Date().toISOString(),
          };
          const transactionResponse = update.data.providerResponse && typeof update.data.providerResponse === "object"
            ? update.data.providerResponse
            : {};
          persistedData = {
            ...update.data,
            providerTransferId: batch.batchReference,
            externalReference: update.reference,
            providerResponse: {
              ...transactionResponse,
              batchReference: batch.batchReference,
              recoveredAfterSubmissionPersistenceFailure: true,
              previousAttempts: [...previousAttempts, previousAttempt].slice(-20),
            },
          };
        }
        await tx.payrollDisbursement.updateMany({
          where: isCurrentBatchAttempt
            ? { id: update.disbursementId, companyId, provider: "MONNIFY", providerTransferId: batch.batchReference, externalReference: update.reference }
            : {
                id: update.disbursementId,
                companyId,
                provider: "MONNIFY",
                status: "FAILED",
                providerTransferId: payout.providerTransferId,
                externalReference: payout.externalReference,
                providerStatus: { in: ["FAILED", "EXPIRED", "REVERSED"] },
              },
          data: persistedData,
        });
      }
      const legacyReservation = await tx.walletLedgerEntry.findUnique({
        where: { reference: `MONNIFY-PAYROLL-RESERVE-${batch.batchReference}` },
        select: { id: true },
      });
      if (legacyReservation && payout && update.data.status === "FAILED") {
        await creditWalletInTransaction(tx, companyId, {
          account: "MONNIFY",
          amount: String(payout.amount),
          reference: `MONNIFY-PAYROLL-REFUND-${batch.id}-${payout.id}`,
          description: `Release funds for failed Monnify salary transfer ${payout.id}`,
          metadata: { provider: "MONNIFY", batchId: batch.id, batchReference: batch.batchReference, disbursementId: payout.id, reason: update.data.failureReason || "Provider confirmed final failure" },
        });
      }
    }

    const batchDisbursements = mappedRows.length
      ? await tx.payrollDisbursement.findMany({
          where: { companyId, provider: "MONNIFY", id: { in: mappedRows.map(([, disbursementId]) => disbursementId) } },
          select: { status: true },
        })
      : [];
    const batchFullyReconciled = isMonnifyBatchFullyReconciled(batch, batchDisbursements);
    persistedBatchStatus = batchFullyReconciled
      && (!summary || !["COMPLETED", "FAILED", "FAILED_ON_ACCOUNTS_VALIDATION", "EXPIRED"].includes(summaryStatus))
      ? "COMPLETED"
      : summaryStatus;
    reconciledTransactions = batchDisbursements.filter((row) => ["PAID", "FAILED"].includes(String(row.status || "").toUpperCase())).length;
    pendingTransactions = Math.max(0, Number(batch.totalTransactions || 0) - reconciledTransactions);

    await tx.companyMonnifyBatch.update({
      where: { id: batch.id },
      data: {
        providerStatus: persistedBatchStatus,
        providerResponse: {
          ...(batch.providerResponse && typeof batch.providerResponse === "object" ? batch.providerResponse : {}),
          ...(summary ? { summary } : {}),
          ...(transactionPayload ? { transactions: transactionPayload } : {}),
          ...(summaryLookupWarning ? { summaryLookupWarning, summaryLookupDiagnostic } : {}),
          ...(transactionHistoryWarning ? { transactionHistoryWarning } : {}),
          _emsTransactionMap: storedMap,
          reconciliation: {
            expectedTransactions: Number(batch.totalTransactions || 0),
            reconciledTransactions,
            pendingTransactions,
            fullyReconciled: batchFullyReconciled,
            providerSummaryStatus: summary ? summaryStatus : null,
            individualStatusLookupCount,
            individualStatusLookupFailureCount,
          },
        },
        lastCheckedAt: new Date(),
      },
    });

    const all = await tx.payrollDisbursement.findMany({
      where: { companyId, periodId: batch.payrollPeriodId },
      select: { status: true },
    });
    if (all.length && all.every((row) => row.status === "PAID")) {
      await tx.payrollPeriod.updateMany({ where: { id: batch.payrollPeriodId, companyId }, data: { status: "PAID" } });
      await tx.payrollItem.updateMany({ where: { companyId, periodId: batch.payrollPeriodId }, data: { status: "PAID" } });
    }
  });

  // Surface a meaningful read-only reconciliation error only when none of the
  // three provider reads gave EMS a usable summary or transaction status.
  if (!summary && reconciledTransactions === 0 && updates.length === 0) {
    const providerMessage = summaryLookupWarning || transactionHistoryWarning || "Monnify did not return a usable status for the submitted employee references.";
    throw new AppError(
      `EMS could not retrieve a final Monnify status for this batch. No new transfer was submitted. Do not retry payroll; check the original references in Monnify and try reconciliation again. ${providerMessage}`,
      502,
      {
        code: "MONNIFY_RECONCILIATION_LOOKUP_FAILED",
        details: {
          provider: "MONNIFY",
          providerCode: summaryLookupDiagnostic?.providerCode || "MONNIFY_RECONCILIATION_LOOKUP_FAILED",
          providerMessage,
          batchReference: batch.batchReference,
          environment: batch.environment,
        },
      },
    );
  }

  return {
    batchReference: batch.batchReference,
    environment: batch.environment,
    summary,
    transactions: transactionPayload,
    summaryLookupWarning,
    transactionHistoryWarning,
    status: persistedBatchStatus,
    reconciledTransactions,
    pendingTransactions,
    individualStatusLookupCount,
    individualStatusLookupFailureCount,
  };
}


const normalizeSingleTransferResult = (response) => {
  const status = transactionStatusOf(response) || "PROCESSING";
  const paid = finalPaidStatuses.has(status);
  const failed = finalFailedStatuses.has(status);
  return {
    status: paid ? "PAID" : failed ? "FAILED" : "PROCESSING",
    providerStatus: status,
    providerTransferId: String(response?.transactionReference ?? response?.transactionId ?? response?.reference ?? "").trim() || null,
    failureReason: failed ? String(response?.responseMessage ?? response?.transactionDescription ?? response?.narration ?? `Monnify transfer status: ${status}`).slice(0, 500) : null,
    paidAt: paid ? new Date() : null,
    verifiedAt: paid || failed ? new Date() : null,
  };
};

export async function submitSinglePayrollTransfer(companyId, periodId, disbursementId, userId) {
  const connection = await requiredConnection(companyId);
  const row = await prisma.payrollDisbursement.findFirst({
    where: { id: disbursementId, companyId, periodId },
    include: { employee: { select: { id: true, firstName: true, middleName: true, lastName: true, employeeNumber: true, bankAccounts: { where: { isActive: true }, orderBy: [{ isPrimary: "desc" }, { updatedAt: "desc" }], take: 1 } } } },
  });
  if (!row) throw new AppError("Payroll disbursement was not found.", 404);
  const isConfirmedFailedRetry = row.status === "FAILED" && row.provider === "MONNIFY"
    && finalFailedStatuses.has(String(row.providerStatus || "").toUpperCase());
  const isUnsubmittedPendingRow = row.status === "PENDING" && !row.provider && !row.externalReference;
  let isRejectedBatchFallback = false;
  let isEligibleUnsubmittedSinglePayment = false;
  if (isUnsubmittedPendingRow) {
    const periodBatches = await prisma.companyMonnifyBatch.findMany({
      where: { companyId, payrollPeriodId: periodId },
      select: { providerStatus: true, providerResponse: true },
    });
    isRejectedBatchFallback = periodBatches.length > 0
      && periodBatches.every((batch) => String(batch.providerStatus || "").toUpperCase() === "SUBMISSION_REJECTED"
        && batch.providerResponse?.singleFallbackAllowed === true);
    isEligibleUnsubmittedSinglePayment = isMonnifySinglePaymentSafeForPendingDisbursement(row.id, periodBatches);
  }
  if (!isConfirmedFailedRetry && !isEligibleUnsubmittedSinglePayment) {
    throw new AppError(
      "This employee cannot be paid individually yet. The employee must still be pending without a transfer reference, and no accepted or uncertain Monnify batch may contain this employee. Reconcile any batch with an unknown or existing employee reference first.",
      409,
      { code: "MONNIFY_SINGLE_RETRY_NOT_ALLOWED" },
    );
  }
  const payrollPeriod = await prisma.payrollPeriod.findFirst({
    where: { id: periodId, companyId, deletedAt: null },
    select: { status: true, isActive: true },
  });
  if (!payrollPeriod || !["FINALIZED", "PARTIALLY_PAID"].includes(payrollPeriod.status) || payrollPeriod.isActive === false) {
    throw new AppError("Individual salary transfers are available only for an active, finalized payroll period with outstanding payments.", 409, { code: "MONNIFY_SINGLE_PAYROLL_NOT_FINALIZED" });
  }
  if (row.status === "FAILED" && row.provider === "MONNIFY" && !finalFailedStatuses.has(String(row.providerStatus || "").toUpperCase())) {
    throw new AppError("Monnify has not confirmed a final failure for this transfer. Refresh its original reference before retrying.", 409, { code: "MONNIFY_SINGLE_RETRY_UNVERIFIED" });
  }
  const account = row.employee?.bankAccounts?.[0];
  if (!account) throw new AppError("This employee has no active bank account. Update the employee bank details first.", 422);
  const [banksPayload, walletPayload] = await Promise.all([
    monnifyEndpoints.banks(connection),
    monnifyEndpoints.balance(connection, connection.sourceAccountNumber),
  ]);
  const availableBalance = Number(walletPayload?.availableBalance ?? walletPayload?.availableBalanceAmount ?? walletPayload?.balance);
  if (!Number.isFinite(availableBalance) || availableBalance < Number(row.amount)) {
    throw new AppError("The available Monnify disbursement balance is lower than this employee's salary. Refresh the wallet balance before submitting an individual transfer.", 409, { code: "MONNIFY_SINGLE_INSUFFICIENT_BALANCE", details: { availableBalance: Number.isFinite(availableBalance) ? availableBalance : null, requiredAmount: Number(row.amount) } });
  }
  const banks = normalizeMonnifyBanks(banksPayload);
  const bankVerification = await verifyMonnifyBeneficiaryBank({
    connection,
    banks,
    bankName: account.bankName,
    suppliedBankCode: account.monnifyBankCode,
    accountNumber: account.accountNumber,
    savedAccountName: account.accountName,
  });
  const bank = bankVerification.bank;
  const verifiedName = bankVerification.verifiedName;
  if (String(account.monnifyBankCode || "") !== bank.code) {
    await prisma.employeeBankAccount.updateMany({ where: { id: account.id }, data: { monnifyBankCode: bank.code, monnifyVerifiedAt: new Date(), accountName: verifiedName } });
  }
  const reference = `EMS-SINGLE-${crypto.randomUUID()}`;
  const claim = await prisma.$transaction(async (tx) => {
    await claimPayrollFundingRoute(tx, { companyId, periodId, fundingRoute: "DIRECT_PROVIDER", provider: "MONNIFY" });
    if (isUnsubmittedPendingRow) {
      // Recheck the batch map inside the serializable claim transaction so a
      // concurrent batch submission cannot race this individual transfer.
      const latestBatches = await tx.companyMonnifyBatch.findMany({
        where: { companyId, payrollPeriodId: periodId },
        select: { providerStatus: true, providerResponse: true },
      });
      if (!isMonnifySinglePaymentSafeForPendingDisbursement(row.id, latestBatches)) {
        throw new AppError("A Monnify batch now contains this employee or has an uncertain reference map. Refresh and reconcile that batch before paying individually.", 409, { code: "MONNIFY_SINGLE_BATCH_RACE_BLOCKED" });
      }
    }
    const updated = await tx.payrollDisbursement.updateMany({
      where: isConfirmedFailedRetry
        ? { id: row.id, companyId, status: "FAILED", provider: "MONNIFY", providerStatus: { in: [...finalFailedStatuses] } }
        : { id: row.id, companyId, status: "PENDING", provider: null, externalReference: null },
      data: {
        fundingRoute: "DIRECT_PROVIDER", method: "MONNIFY_SINGLE_TRANSFER", status: "PROCESSING", provider: "MONNIFY",
        providerStatus: "SUBMITTING_SINGLE", providerTransferId: reference, externalReference: reference,
        providerResponse: { _emsSingleTransfer: true, status: "SUBMITTING", recoveredFromRejectedBatch: isRejectedBatchFallback, paidFromUnsubmittedPendingRow: isEligibleUnsubmittedSinglePayment },
        failureReason: null, updatedBy: userId,
      },
    });
    return updated;
  }, { isolationLevel: "Serializable" });
  if (claim.count !== 1) throw new AppError("This salary is already being submitted or its status changed. Refresh the payroll register before trying again.", 409, { code: "MONNIFY_SINGLE_RETRY_ALREADY_CLAIMED" });

  let response;
  try {
    response = await monnifyEndpoints.submitSingle(connection, {
      amount: Number(row.amount), reference,
      narration: `Salary payment - ${employeeDisplayName(row.employee)}`.slice(0, 80),
      destinationBankCode: bank.code,
      destinationAccountNumber: account.accountNumber,
      destinationAccountName: verifiedName,
      currency: "NGN",
      sourceAccountNumber: connection.sourceAccountNumber,
    });
  } catch (error) {
    const diagnostic = monnifyFailureDiagnostic(error);
    const explicitRejection = isDefinitiveMonnifyRejection(error);
    const status = explicitRejection ? "FAILED" : "REQUIRES_REVIEW";
    const providerStatus = explicitRejection ? "FAILED" : "SUBMISSION_UNKNOWN";
    logMonnifyEvent("monnify_single_payroll_submission_failed", {
      periodId, disbursementId: row.id, reference, environment: connection.environment,
      providerStatus, ...diagnostic,
    });
    await prisma.payrollDisbursement.updateMany({
      where: { id: row.id, companyId, externalReference: reference },
      data: {
        status,
        providerStatus,
        failureReason: explicitRejection
          ? `Monnify rejected this individual transfer (${diagnostic.providerCode}): ${diagnostic.providerMessage}`.slice(0, 500)
          : "Monnify submission outcome is uncertain. Check this exact reference in Monnify before attempting another transfer.",
        providerResponse: { _emsSingleTransfer: true, status: providerStatus, error: diagnostic },
      },
    });
    if (explicitRejection) {
      throw new AppError(`Monnify rejected this individual salary transfer (${diagnostic.providerCode}): ${diagnostic.providerMessage}. The transfer is marked FAILED; review the reason before trying again.`, 422, { code: "MONNIFY_SINGLE_SUBMISSION_REJECTED", details: { reference, providerCode: diagnostic.providerCode, providerMessage: diagnostic.providerMessage } });
    }
    throw new AppError(`Monnify's response for reference ${reference} is uncertain. Do not retry this salary until you check this exact reference in Monnify. ${diagnostic.providerMessage}`, 502, { code: "MONNIFY_SINGLE_SUBMISSION_UNKNOWN", details: { reference, providerCode: diagnostic.providerCode, providerMessage: diagnostic.providerMessage } });
  }
  const result = normalizeSingleTransferResult(response);
  await prisma.$transaction(async (tx) => {
    await tx.payrollDisbursement.update({ where: { id: row.id }, data: {
      ...result, provider: "MONNIFY", providerTransferId: result.providerTransferId || reference,
      providerResponse: { ...response, _emsSingleTransfer: true, recoveredFromRejectedBatch: isRejectedBatchFallback, paidFromUnsubmittedPendingRow: isEligibleUnsubmittedSinglePayment },
      externalReference: reference, updatedBy: userId, failureReason: result.failureReason,
    } });
    const legacyReservation = await tx.walletLedgerEntry.findUnique({ where: { reference: `MONNIFY-SINGLE-RETRY-RESERVE-${row.id}-${reference}` }, select: { id: true } });
    if (legacyReservation && result.status === "FAILED") await creditWalletInTransaction(tx, companyId, {
      account: "MONNIFY", amount: String(row.amount),
      reference: `MONNIFY-SINGLE-RETRY-REFUND-${row.id}-${reference}`,
      description: `Release failed Monnify salary retry ${row.id}`,
      metadata: { provider: "MONNIFY", disbursementId: row.id, externalReference: reference, reason: result.failureReason },
    });
  }, { isolationLevel: "Serializable" });
  if (result.status === "PAID") {
    const remaining = await prisma.payrollDisbursement.count({ where: { companyId, periodId, status: { not: "PAID" } } });
    if (remaining === 0) {
      await prisma.payrollPeriod.updateMany({ where: { id: periodId, companyId }, data: { status: "PAID" } });
      await prisma.payrollItem.updateMany({ where: { companyId, periodId }, data: { status: "PAID" } });
    }
  }
  return { disbursementId: row.id, reference, ...result, requiresOtp: result.providerStatus === "PENDING_AUTHORIZATION" };
}


export async function authorizeSinglePayrollTransfer(companyId, disbursementId, otp) {
  const row = await prisma.payrollDisbursement.findFirst({ where: { id: disbursementId, companyId, provider: "MONNIFY" } });
  if (!row || !row.externalReference) throw new AppError("Monnify single transfer reference was not found.", 404);
  if (!/^\d{4,10}$/.test(String(otp || ""))) throw new AppError("Enter a valid OTP.", 400);
  if (String(row.providerStatus).toUpperCase() !== "PENDING_AUTHORIZATION") throw new AppError("This transfer is not waiting for OTP authorization.", 409);
  const connection = await requiredConnection(companyId);
  const response = await monnifyEndpoints.authorizeSingle(connection, row.externalReference, String(otp || "").trim());
  const result = normalizeSingleTransferResult(response);
  await prisma.$transaction(async (tx) => {
    await tx.payrollDisbursement.update({ where: { id: row.id }, data: { ...result, providerResponse: { ...response, _emsSingleTransfer: true } } });
    const legacyReservation = await tx.walletLedgerEntry.findUnique({ where: { reference: `MONNIFY-SINGLE-RETRY-RESERVE-${row.id}-${row.externalReference}` }, select: { id: true } });
    if (legacyReservation && result.status === "FAILED") await creditWalletInTransaction(tx, companyId, {
      account: "MONNIFY", amount: String(row.amount),
      reference: `MONNIFY-SINGLE-RETRY-REFUND-${row.id}-${row.externalReference}`,
      description: `Release failed Monnify salary retry ${row.id}`,
      metadata: { provider: "MONNIFY", disbursementId: row.id, externalReference: row.externalReference, reason: result.failureReason },
    });
  }, { isolationLevel: "Serializable" });
  if (result.status === "PAID") {
    const remaining = await prisma.payrollDisbursement.count({ where: { companyId, periodId: row.periodId, status: { not: "PAID" } } });
    if (remaining === 0) {
      await prisma.payrollPeriod.updateMany({ where: { id: row.periodId, companyId }, data: { status: "PAID" } });
      await prisma.payrollItem.updateMany({ where: { companyId, periodId: row.periodId }, data: { status: "PAID" } });
    }
  }
  return { disbursementId: row.id, reference: row.externalReference, ...result };
}

export async function refreshSinglePayrollTransfer(companyId, disbursementId) {
  const row = await prisma.payrollDisbursement.findFirst({ where: { id: disbursementId, companyId, provider: "MONNIFY" } });
  if (!row || !row.externalReference) throw new AppError("Monnify single transfer reference was not found.", 404);
  const connection = await requiredConnection(companyId);
  let response;
  try {
    response = await monnifyEndpoints.singleStatus(connection, row.externalReference);
  } catch (error) {
    const providerCode = String(error?.details?.providerCode || error?.code || "").toUpperCase();
    if (providerCode === "D02" && error?.details?.provider === "MONNIFY") {
      const message = "Monnify confirmed that this individual transfer reference does not exist. It is safe to submit this salary again after reviewing the beneficiary and wallet balance.";
      await prisma.payrollDisbursement.updateMany({
        where: { id: row.id, companyId, externalReference: row.externalReference },
        data: { status: "FAILED", providerStatus: "FAILED", failureReason: message, providerResponse: { _emsSingleTransfer: true, status: "FAILED", notFoundConfirmed: true, providerCode } },
      });
      return { disbursementId: row.id, reference: row.externalReference, status: "FAILED", providerStatus: "FAILED", failureReason: message, confirmedNotFound: true };
    }
    throw error;
  }
  const result = normalizeSingleTransferResult(response);
  await prisma.$transaction(async (tx) => {
    await tx.payrollDisbursement.update({ where: { id: row.id }, data: { ...result, providerResponse: { ...response, _emsSingleTransfer: true } } });
    const legacyReservation = await tx.walletLedgerEntry.findUnique({ where: { reference: `MONNIFY-SINGLE-RETRY-RESERVE-${row.id}-${row.externalReference}` }, select: { id: true } });
    if (legacyReservation && result.status === "FAILED" && row.providerResponse?._emsSingleTransfer) await creditWalletInTransaction(tx, companyId, {
      account: "MONNIFY", amount: String(row.amount),
      reference: `MONNIFY-SINGLE-RETRY-REFUND-${row.id}-${row.externalReference}`,
      description: `Release failed Monnify salary retry ${row.id}`,
      metadata: { provider: "MONNIFY", disbursementId: row.id, externalReference: row.externalReference, reason: result.failureReason },
    });
  }, { isolationLevel: "Serializable" });
  if (result.status === "PAID") {
    const remaining = await prisma.payrollDisbursement.count({ where: { companyId: row.companyId, periodId: row.periodId, status: { not: "PAID" } } });
    if (remaining === 0) {
      await prisma.payrollPeriod.updateMany({ where: { id: row.periodId, companyId }, data: { status: "PAID" } });
      await prisma.payrollItem.updateMany({ where: { companyId, periodId: row.periodId }, data: { status: "PAID" } });
    }
  }
  return { disbursementId: row.id, reference: row.externalReference, ...result };
}


export async function authorizeBatch(companyId, batchId, otp) {
  const batch = await prisma.companyMonnifyBatch.findFirst({ where: { id: batchId, companyId } });
  if (!batch) throw new AppError("Monnify batch not found.", 404);
  if (!["PENDING_AUTHORIZATION", "PENDING_BATCH_AUTHORIZATION"].includes(String(batch.providerStatus || "").toUpperCase())) {
    throw new AppError(`This batch is not awaiting OTP authorization (status: ${batch.providerStatus}).`, 409);
  }
  if (!/^\d{4,10}$/.test(String(otp || ""))) throw new AppError("Enter a valid OTP.", 400);
  const connection = await requiredConnection(companyId);
  assertBatchEnvironment(connection, batch);
  const transactionMap = batch.providerResponse?._emsTransactionMap || {};
  let result;
  let recoveredAfterNetworkError = false;
  try {
    result = await monnifyEndpoints.authorizeBatch(connection, batch.batchReference, String(otp).trim());
  } catch (authorizationError) {
    // A timeout can occur after Monnify accepted the OTP. Check the original
    // batch reference before reporting failure or offering another submission.
    let summary;
    try {
      summary = await monnifyEndpoints.batchStatus(connection, batch.batchReference);
    } catch (statusError) {
      throw new AppError(
        `The OTP authorization response was interrupted and EMS could not confirm the provider outcome. No new salary batch was created. Refresh & reconcile batch ${batch.batchReference} before resending an OTP or retrying any employee.`,
        502,
        { code: "MONNIFY_BATCH_AUTHORIZATION_OUTCOME_UNKNOWN", details: { batchId: batch.id, batchReference: batch.batchReference, authorizationCode: authorizationError?.details?.providerCode || authorizationError?.code || null, statusLookupCode: statusError?.details?.providerCode || statusError?.code || null } },
      );
    }
    const observedStatus = String(summary?.batchStatus || summary?.status || "").toUpperCase();
    if (["AWAITING_PROCESSING", "IN_PROGRESS", "COMPLETED"].includes(observedStatus)) {
      result = summary;
      recoveredAfterNetworkError = true;
    } else {
      if (observedStatus) {
        await prisma.companyMonnifyBatch.update({
          where: { id: batch.id },
          data: {
            providerStatus: observedStatus,
            providerResponse: { ...(batch.providerResponse && typeof batch.providerResponse === "object" ? batch.providerResponse : {}), lastAuthorizationCheck: summary, lastAuthorizationCheckAt: new Date().toISOString(), _emsTransactionMap: transactionMap },
            lastCheckedAt: new Date(),
          },
        });
      }
      if (observedStatus === "EXPIRED") {
        throw new AppError("Monnify confirms that this batch's OTP authorization expired. Do not resend the expired code or submit another batch yet. Run Refresh & reconcile; EMS will offer a new batch only for employees confirmed as unpaid/failed.", 409, { code: "MONNIFY_BATCH_OTP_EXPIRED", details: { batchId: batch.id, batchReference: batch.batchReference } });
      }
      // If Monnify still reports pending authorization, this was not confirmed
      // as accepted. Preserve the original batch and allow a resend/new code.
      throw authorizationError;
    }
  }
  const status = String(result.batchStatus || result.status || "AWAITING_PROCESSING").toUpperCase();
  const priorResponse = batch.providerResponse && typeof batch.providerResponse === "object" ? batch.providerResponse : {};
  await prisma.$transaction(async (tx) => {
    await tx.companyMonnifyBatch.update({
      where: { id: batch.id },
      data: {
        providerStatus: status,
        providerResponse: { ...priorResponse, authorization: result, authorizationRecoveredAfterNetworkError: recoveredAfterNetworkError, authorizedAt: new Date().toISOString(), _emsTransactionMap: transactionMap },
        authorizedAt: new Date(),
      },
    });
    const disbursementIds = Object.values(transactionMap).filter((value) => typeof value === "string");
    if (disbursementIds.length) await tx.payrollDisbursement.updateMany({
      where: { companyId, provider: "MONNIFY", providerTransferId: batch.batchReference, id: { in: disbursementIds }, status: "PROCESSING" },
      data: { providerStatus: status },
    });
  });
  return { batchReference: batch.batchReference, status, environment: batch.environment, recoveredAfterNetworkError };
}

export async function resendBatchOtp(companyId, batchId) {
  const batch = await prisma.companyMonnifyBatch.findFirst({ where: { id: batchId, companyId } });
  if (!batch) throw new AppError("Monnify batch not found.", 404);
  const currentStatus = String(batch.providerStatus || "").toUpperCase();
  if (!["PENDING_AUTHORIZATION", "PENDING_BATCH_AUTHORIZATION", "OTP_EMAIL_DISPATCH_FAILED"].includes(currentStatus)) {
    const expired = currentStatus === "EXPIRED";
    throw new AppError(
      expired
        ? "This batch OTP has expired. Monnify requires a new transfer after expiry. Refresh & reconcile the original batch first; EMS will then prepare a new batch containing only confirmed unpaid employees."
        : `OTP resend is only available while Monnify is awaiting authorization or reports OTP_EMAIL_DISPATCH_FAILED (current status: ${batch.providerStatus}).`,
      409,
      { code: expired ? "MONNIFY_BATCH_OTP_EXPIRED" : "MONNIFY_OTP_RESEND_NOT_AVAILABLE", details: { batchId: batch.id, batchReference: batch.batchReference, providerStatus: currentStatus } },
    );
  }
  const connection = await requiredConnection(companyId);
  assertBatchEnvironment(connection, batch);
  const transactionMap = batch.providerResponse?._emsTransactionMap || {};
  let result;
  let recoveredAfterNetworkError = false;
  try {
    result = await monnifyEndpoints.resendBatchOtp(connection, batch.batchReference);
  } catch (resendError) {
    // A timeout may occur after Monnify has sent the new OTP. Re-read the same
    // batch so EMS can detect expiry or an authorization already completed.
    let summary;
    try {
      summary = await monnifyEndpoints.batchStatus(connection, batch.batchReference);
    } catch (statusError) {
      throw new AppError(
        `The OTP resend response was interrupted and Monnify's batch status could not be checked. Keep this original batch; do not submit another salary batch. Refresh & reconcile the same batch, then retry Resend OTP if it is still awaiting authorization.`,
        502,
        { code: "MONNIFY_BATCH_OTP_RESEND_OUTCOME_UNKNOWN", details: { batchId: batch.id, batchReference: batch.batchReference, resendCode: resendError?.details?.providerCode || resendError?.code || null, statusLookupCode: statusError?.details?.providerCode || statusError?.code || null } },
      );
    }
    const observedStatus = String(summary?.batchStatus || summary?.status || "").toUpperCase();
    if (observedStatus === "EXPIRED") {
      await prisma.companyMonnifyBatch.update({ where: { id: batch.id }, data: { providerStatus: observedStatus, providerResponse: { ...(batch.providerResponse && typeof batch.providerResponse === "object" ? batch.providerResponse : {}), lastOtpResendCheck: summary, lastOtpResendCheckAt: new Date().toISOString(), _emsTransactionMap: transactionMap }, lastCheckedAt: new Date() } });
      throw new AppError("Monnify confirms that this batch has expired. Run Refresh & reconcile before creating a new batch; EMS will include only employees confirmed unpaid/failed.", 409, { code: "MONNIFY_BATCH_OTP_EXPIRED", details: { batchId: batch.id, batchReference: batch.batchReference } });
    }
    if (["AWAITING_PROCESSING", "IN_PROGRESS", "COMPLETED"].includes(observedStatus)) {
      result = summary;
      recoveredAfterNetworkError = true;
    } else if (["PENDING_AUTHORIZATION", "PENDING_BATCH_AUTHORIZATION", "OTP_EMAIL_DISPATCH_FAILED"].includes(observedStatus)) {
      throw resendError;
    } else {
      throw new AppError("EMS could not determine whether Monnify resent the OTP. The original batch is preserved. Refresh its status before retrying this action.", 502, { code: "MONNIFY_BATCH_OTP_RESEND_OUTCOME_UNKNOWN", details: { batchId: batch.id, batchReference: batch.batchReference, providerStatus: observedStatus || null } });
    }
  }
  // The batch resend endpoint commonly returns only a message, not a new
  // batchStatus. A successful resend from OTP_EMAIL_DISPATCH_FAILED means the
  // original batch is again awaiting the user to enter the new OTP.
  const status = String(result.batchStatus || result.status || (currentStatus === "OTP_EMAIL_DISPATCH_FAILED" ? "PENDING_AUTHORIZATION" : currentStatus) || "PENDING_AUTHORIZATION").toUpperCase();
  const priorResponse = batch.providerResponse && typeof batch.providerResponse === "object" ? batch.providerResponse : {};
  const priorResends = Array.isArray(priorResponse.otpResends) ? priorResponse.otpResends : [];
  await prisma.$transaction(async (tx) => {
    await tx.companyMonnifyBatch.update({
      where: { id: batch.id },
      data: {
        providerStatus: status,
        providerResponse: {
          ...priorResponse,
          otpResends: [...priorResends, { requestedAt: new Date().toISOString(), response: result, recoveredAfterNetworkError }].slice(-20),
          _emsTransactionMap: transactionMap,
        },
      },
    });
    const disbursementIds = Object.values(transactionMap).filter((value) => typeof value === "string");
    if (disbursementIds.length) await tx.payrollDisbursement.updateMany({
      where: { companyId, provider: "MONNIFY", providerTransferId: batch.batchReference, id: { in: disbursementIds }, status: "PROCESSING" },
      data: { providerStatus: status },
    });
  });
  return { batchReference: batch.batchReference, status, environment: batch.environment, resentAt: new Date().toISOString(), recoveredAfterNetworkError };
}

export async function refreshBatch(companyId, batchId) {
  const batch = await prisma.companyMonnifyBatch.findFirst({ where: { id: batchId, companyId } });
  if (!batch) throw new AppError("Monnify batch not found.", 404);
  const connection = await requiredConnection(companyId);
  assertBatchEnvironment(connection, batch);
  const [summary, transactions] = await Promise.all([
    monnifyEndpoints.batchStatus(connection, batch.batchReference),
    monnifyEndpoints.batchTransactions(connection, batch.batchReference),
  ]);
  await prisma.companyMonnifyBatch.update({
    where: { id: batch.id },
    data: { providerStatus: summary.batchStatus || batch.providerStatus, providerResponse: { summary, transactions }, lastCheckedAt: new Date() },
  });
  return { batchReference: batch.batchReference, environment: batch.environment, summary, transactions };
}

export async function listBatches(companyId) {
  const batches = await prisma.companyMonnifyBatch.findMany({
    where: { companyId },
    orderBy: { createdAt: "desc" },
    take: 50,
    select: {
      id: true,
      payrollPeriodId: true,
      batchReference: true,
      providerStatus: true,
      environment: true,
      totalAmount: true,
      totalTransactions: true,
      authorizedAt: true,
      lastCheckedAt: true,
      createdAt: true,
      providerResponse: true,
    },
  });
  // Resolve rows from each batch's immutable reference map, not only the
  // disbursement's current providerTransferId. A confirmed failed row may later
  // be submitted in a new batch, which intentionally updates its current ref.
  const disbursementIdsByBatch = new Map(batches.map((batch) => [
    batch.id,
    [...new Set(Object.values(normalizeMonnifyTransactionMap(batch.providerResponse)).filter((id) => typeof id === "string" && id.length > 0))],
  ]));
  const allDisbursementIds = [...new Set([...disbursementIdsByBatch.values()].flat())];
  const mappedRows = allDisbursementIds.length ? await prisma.payrollDisbursement.findMany({
    where: { companyId, id: { in: allDisbursementIds } },
    select: { id: true, status: true, providerTransferId: true },
  }) : [];
  const rowsByDisbursementId = new Map(mappedRows.map((row) => [row.id, row]));
  return batches.map((batch) => {
    const savedError = batch.providerResponse?.error || batch.providerResponse?._emsPersistenceError || null;
    const nestedError = savedError?.error || savedError;
    const rows = (disbursementIdsByBatch.get(batch.id) || []).map((id) => rowsByDisbursementId.get(id)).filter(Boolean);
    const savedReconciliation = batch.providerResponse?.reconciliation;
    const hasSavedReconciliation = savedReconciliation && typeof savedReconciliation.fullyReconciled === "boolean";
    const reconciliationPending = Number(batch.totalTransactions || 0) > 0
      && (hasSavedReconciliation
        ? savedReconciliation.fullyReconciled !== true
        : rows.length !== Number(batch.totalTransactions || 0)
          || rows.some((row) => !["PAID", "FAILED"].includes(String(row.status || "").toUpperCase())));
    const reconciledTransactions = hasSavedReconciliation
      ? Number(savedReconciliation.reconciledTransactions || 0)
      : rows.filter((row) => ["PAID", "FAILED"].includes(String(row.status || "").toUpperCase())).length;
    return {
      id: batch.id,
      payrollPeriodId: batch.payrollPeriodId,
      batchReference: batch.batchReference,
      providerStatus: batch.providerStatus,
      reconciliationPending,
      reconciledTransactions,
      singleFallbackAllowed: batch.providerResponse?.singleFallbackAllowed === true,
      environment: batch.environment,
      totalAmount: batch.totalAmount,
      totalTransactions: batch.totalTransactions,
      authorizedAt: batch.authorizedAt,
      lastCheckedAt: batch.lastCheckedAt,
      createdAt: batch.createdAt,
      providerError: nestedError ? {
        providerCode: nestedError.providerCode || nestedError.errorCode || null,
        providerMessage: nestedError.providerMessage || nestedError.message || null,
      } : null,
    };
  });
}
