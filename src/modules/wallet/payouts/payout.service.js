import crypto from "node:crypto";
import prisma from "../../../config/database.js";
import AppError from "../../../common/errors/AppError.js";
import * as monnifyService from "../../payments/monnify/monnify.service.js";
import * as companyPaystackService from "../../payments/company-paystack/company-paystack.service.js";
import { getBankDirectory } from "../../payments/bank-directory.service.js";
import {
  getFlutterwavePayoutSubaccountBalance,
  getFlutterwaveTransferFee,
  initiateFlutterwaveTransfer,
  resolveFlutterwavePayoutBankAccount,
  verifyFlutterwaveTransfer,
} from "../../payments/flutterwave/flutterwave.transfer.client.js";
import { companyPaystackEndpoints } from "../../payments/company-paystack/company-paystack.client.js";
import { monnifyEndpoints } from "../../payments/monnify/monnify.client.js";
import { decryptPayoutAccountNumber, encryptPayoutAccountNumber } from "./payout.crypto.js";

const masked = (last4) => `••••${String(last4 || "").slice(-4)}`;
const safeSource = (provider, values = {}) => ({ provider, configured: false, balanceAvailable: false, currency: "NGN", availableBalance: null, ...values });

export async function getCompanyPayoutBankAccount(companyId) {
  const row = await prisma.companyPayoutBankAccount.findUnique({ where: { companyId } });
  if (!row) return { configured: false };
  return {
    configured: true,
    accountNumberMasked: masked(row.accountNumberLast4),
    accountNumberLast4: row.accountNumberLast4,
    accountName: row.accountName,
    bankName: row.bankName,
    providerBankCodes: row.providerBankCodes || {},
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function saveCompanyPayoutBankAccount(companyId, userId, input) {
  const accountNumber = String(input.accountNumber || "").trim();
  const accountName = String(input.accountName || "").trim();
  const bankName = String(input.bankName || "").trim();
  const codes = input.providerBankCodes || {};
  if (!/^\d{10}$/.test(accountNumber)) throw new AppError("Enter a valid 10-digit Nigerian bank account number.", 400, { code: "PAYOUT_BANK_ACCOUNT_INVALID" });
  if (accountName.length < 2 || accountName.length > 120) throw new AppError("Enter the verified bank account name.", 400, { code: "PAYOUT_BANK_ACCOUNT_NAME_INVALID" });
  if (bankName.length < 2 || bankName.length > 120) throw new AppError("Select a valid destination bank.", 400, { code: "PAYOUT_BANK_NAME_INVALID" });
  const providerBankCodes = {};
  for (const provider of ["MONNIFY", "PAYSTACK", "FLUTTERWAVE"]) {
    const code = String(codes[provider] || "").trim();
    if (code && !/^[A-Za-z0-9_-]{1,32}$/.test(code)) throw new AppError(`Invalid ${provider} bank code.`, 400, { code: "PAYOUT_PROVIDER_BANK_CODE_INVALID" });
    if (code) providerBankCodes[provider] = code;
  }
  if (!Object.keys(providerBankCodes).length) throw new AppError("Save at least one provider-specific bank code. Provider bank codes cannot safely be shared between gateways.", 400, { code: "PAYOUT_PROVIDER_BANK_CODE_REQUIRED" });

  const data = {
    accountNumberCiphertext: encryptPayoutAccountNumber(accountNumber),
    accountNumberLast4: accountNumber.slice(-4),
    accountName,
    bankName,
    providerBankCodes,
    updatedByUserId: userId || null,
  };
  const saved = await prisma.companyPayoutBankAccount.upsert({
    where: { companyId },
    create: { companyId, ...data, createdByUserId: userId || null },
    update: data,
  });
  await prisma.auditLog.create({ data: { companyId, userId: userId || null, action: "UPDATE", module: "wallet", resource: "company_payout_bank_account", resourceId: saved.id, description: "Updated the company's encrypted payout destination bank profile.", metadata: { bankName: saved.bankName, accountLast4: saved.accountNumberLast4, providerBankCodes: saved.providerBankCodes } } });
  return {
    configured: true,
    accountNumberMasked: masked(saved.accountNumberLast4),
    accountNumberLast4: saved.accountNumberLast4,
    accountName: saved.accountName,
    bankName: saved.bankName,
    providerBankCodes: saved.providerBankCodes || {},
    verificationRequiredAtWithdrawal: true,
    message: "Company bank details saved securely. The selected payout provider will perform a fresh account-name enquiry before each withdrawal.",
  };
}

export async function getPayoutSources(companyId) {
  const [monnify, paystack, company, paystackConnection, monnifyConnection, openWithdrawals] = await Promise.all([
    monnifyService.getSettlementStatus(companyId).then((data) => ({ data, error: null })).catch((error) => ({ data: null, error })),
    companyPaystackService.getSettlementStatus(companyId).then((data) => ({ data, error: null })).catch((error) => ({ data: null, error })),
    prisma.company.findUnique({ where: { id: companyId }, select: { flutterwavePayoutAccountReference: true, flutterwavePayoutNuban: true, flutterwavePayoutBankName: true, flutterwavePayoutBankCode: true } }),
    prisma.companyPaystackConnection.findUnique({ where: { companyId }, select: { environment: true, isActive: true, transferEligibilityStatus: true, transferEligibilityMessage: true } }),
    prisma.companyMonnifyConnection.findUnique({ where: { companyId }, select: { environment: true, isActive: true, sourceAccountNumber: true } }),
    prisma.walletWithdrawal.findMany({ where: { companyId, status: { in: ACTIVE_WITHDRAWAL_STATUSES } }, select: { provider: true, amount: true, estimatedFee: true } }),
  ]);

  let flutterwave = null;
  let flutterwaveError = null;
  if (company?.flutterwavePayoutAccountReference && process.env.FLUTTERWAVE_SECRET_KEY) {
    try { flutterwave = await getFlutterwavePayoutSubaccountBalance(company.flutterwavePayoutAccountReference); }
    catch (error) { flutterwaveError = error; }
  }

  const reserved = Object.fromEntries(["MONNIFY", "PAYSTACK", "FLUTTERWAVE"].map((provider) => [provider,
    openWithdrawals.filter((row) => row.provider === provider).reduce((sum, row) => sum + moneyNumber(row.amount) + moneyNumber(row.estimatedFee), 0),
  ]));
  const withReserved = (source) => ({ ...source, reservedForPendingWithdrawals: reserved[source.provider] || 0,
    withdrawableAfterReservations: source.balanceAvailable ? Math.max(0, moneyNumber(source.availableBalance) - (reserved[source.provider] || 0)) : null });

  return {
    sources: [
      withReserved(safeSource("MONNIFY", monnify.data ? {
        configured: true, balanceAvailable: true, availableBalance: Number(monnify.data.availableDisbursementBalance),
        accountNumber: monnify.data.sourceAccountNumber, environment: monnify.data.environment,
        balanceSource: "LIVE_PROVIDER_BALANCE", checkedAt: monnify.data.balanceCheckedAt,
      } : { configured: Boolean(monnifyConnection?.isActive), balanceError: monnify.error?.message || "Monnify is not connected." })),
      withReserved(safeSource("PAYSTACK", paystack.data ? {
        configured: true, balanceAvailable: true, availableBalance: Number(paystack.data.availableDisbursementBalance),
        environment: paystack.data.environment, balanceSource: "LIVE_PROVIDER_BALANCE", checkedAt: paystack.data.balanceCheckedAt,
        transferEligibilityStatus: paystackConnection?.transferEligibilityStatus || "UNKNOWN",
        transferEligibilityMessage: paystackConnection?.transferEligibilityMessage || null,
      } : { configured: Boolean(paystackConnection?.isActive), balanceError: paystack.error?.message || "Company Paystack is not connected." })),
      withReserved(safeSource("FLUTTERWAVE", flutterwave ? {
        configured: true, balanceAvailable: true, availableBalance: Number(flutterwave.availableBalance),
        accountNumber: company.flutterwavePayoutNuban || null, bankName: company.flutterwavePayoutBankName || null,
        bankCode: company.flutterwavePayoutBankCode || null, accountReferenceMasked: `••••${String(company.flutterwavePayoutAccountReference).slice(-6)}`,
        balanceSource: "LIVE_PROVIDER_BALANCE", checkedAt: new Date().toISOString(),
      } : {
        configured: Boolean(company?.flutterwavePayoutAccountReference),
        balanceError: flutterwaveError?.message || (!company?.flutterwavePayoutAccountReference ? "Create the company's Flutterwave PSA payout wallet and issue its static account first." : "Flutterwave payout balance is unavailable."),
        accountNumber: company?.flutterwavePayoutNuban || null, bankName: company?.flutterwavePayoutBankName || null,
      })),
    ],
    accountingNotice: "These are live provider payout balances. EMS internal ledger allocations (GENERAL, PAYSTACK and MONNIFY) are not bank accounts and are not withdrawable provider funds.",
  };
}

export async function getPayoutBanks(companyId, providerInput) {
  const provider = String(providerInput || "").trim().toUpperCase();
  if (provider === "MONNIFY") {
    const result = await monnifyService.listBanks(companyId);
    return { provider, environment: result.environment, banks: result.banks.map((row) => ({ name: row.name, code: row.code })) };
  }
  if (provider === "PAYSTACK") {
    const banks = await companyPaystackService.listBanks(companyId);
    return { provider, banks: banks.map((row) => ({ name: row.name, code: row.code })) };
  }
  if (provider === "FLUTTERWAVE") {
    const directory = await getBankDirectory();
    const result = directory.providers?.FLUTTERWAVE;
    if (!result?.available) throw new AppError(result?.error || "Flutterwave bank directory is unavailable.", 503, { code: "FLUTTERWAVE_BANK_DIRECTORY_UNAVAILABLE" });
    return { provider, banks: result.banks.map((row) => ({ name: row.name, code: row.code })) };
  }
  throw new AppError("Choose MONNIFY, PAYSTACK or FLUTTERWAVE.", 400, { code: "PAYOUT_PROVIDER_INVALID" });
}


const ACTIVE_WITHDRAWAL_STATUSES = ["PROCESSING", "AWAITING_AUTHORIZATION", "REQUIRES_REVIEW"];
const moneyNumber = (value) => Number(Number(value || 0).toFixed(2));
const newReference = () => `EMS-WD-${Date.now()}-${crypto.randomBytes(8).toString("hex").toUpperCase()}`;
const safeProviderResponse = (response, extra = {}) => {
  const data = response?.data || response?.responseBody || response || {};
  const result = {
    status: data.status || data.transactionStatus || data.transfer_status || response?.responseCode || null,
    message: data.message || data.complete_message || response?.responseMessage || null,
    id: data.id == null ? null : String(data.id),
    reference: data.reference || null,
    transactionReference: data.transactionReference || null,
    transferCode: data.transfer_code || extra.transferCode || null,
    fee: data.fee ?? data.totalFee ?? null,
    responseCode: response?.responseCode || null,
  };
  return Object.fromEntries(Object.entries(result).filter(([, value]) => value !== null && value !== undefined));
};

const safeWithdrawal = (row) => ({
  id: row.id, provider: row.provider, status: row.status, amount: String(row.amount),
  estimatedFee: row.estimatedFee == null ? null : String(row.estimatedFee), currency: row.currency,
  reference: row.reference, destinationAccountMasked: masked(row.destinationAccountLast4),
  destinationAccountLast4: row.destinationAccountLast4, destinationAccountName: row.destinationAccountName,
  destinationBankName: row.destinationBankName, narration: row.narration, reason: row.reason,
  requestedByUserId: row.requestedByUserId, reviewedByUserId: row.reviewedByUserId,
  reviewNote: row.reviewNote, providerStatus: row.providerStatus, providerTransferId: row.providerTransferId,
  failureReason: row.failureReason, createdAt: row.createdAt, updatedAt: row.updatedAt,
  submittedAt: row.submittedAt, completedAt: row.completedAt,
  reconciliationAttempts: Number(row.reconciliationAttempts || 0),
  lastReconciledAt: row.lastReconciledAt || null,
  nextReconciliationAt: row.nextReconciliationAt || null,
});

async function getProviderSourceBalance(companyId, provider) {
  if (provider === "MONNIFY") {
    const data = await monnifyService.getSettlementStatus(companyId);
    return { balance: moneyNumber(data.availableDisbursementBalance), environment: data.environment };
  }
  if (provider === "PAYSTACK") {
    const connection = await prisma.companyPaystackConnection.findUnique({ where: { companyId }, select: { transferEligibilityStatus: true, transferEligibilityMessage: true } });
    if (connection?.transferEligibilityStatus === "RESTRICTED") throw new AppError(connection.transferEligibilityMessage || "Paystack Transfers are restricted for this company account.", 409, { code: "PAYSTACK_COMPANY_TRANSFER_RESTRICTED" });
    const data = await companyPaystackService.getSettlementStatus(companyId);
    return { balance: moneyNumber(data.availableDisbursementBalance), environment: data.environment };
  }
  if (provider === "FLUTTERWAVE") {
    const company = await prisma.company.findUnique({ where: { id: companyId }, select: { flutterwavePayoutAccountReference: true } });
    if (!company?.flutterwavePayoutAccountReference) throw new AppError("Create the company's Flutterwave PSA payout wallet and issue its static account before withdrawing.", 409, { code: "FLUTTERWAVE_PAYOUT_WALLET_REQUIRED" });
    if (!process.env.FLUTTERWAVE_SECRET_KEY) throw new AppError("Flutterwave is not configured on this EMS server.", 503, { code: "FLUTTERWAVE_NOT_CONFIGURED" });
    const balance = await getFlutterwavePayoutSubaccountBalance(company.flutterwavePayoutAccountReference);
    return { balance: moneyNumber(balance.availableBalance), environment: "provider-managed", accountReference: company.flutterwavePayoutAccountReference };
  }
  throw new AppError("Unsupported payout provider.", 400, { code: "PAYOUT_PROVIDER_INVALID" });
}

async function resolveWithdrawalDestination(companyId, provider, input) {
  let accountNumber = String(input.accountNumber || "").trim();
  let accountName = String(input.accountName || "").trim();
  let bankName = String(input.bankName || "").trim();
  let bankCode = String(input.bankCode || "").trim();
  if (!accountNumber) {
    const saved = await prisma.companyPayoutBankAccount.findUnique({ where: { companyId } });
    if (!saved) throw new AppError("Save a company bank account or enter a destination bank account.", 400, { code: "PAYOUT_DESTINATION_REQUIRED" });
    accountNumber = decryptPayoutAccountNumber(saved.accountNumberCiphertext);
    accountName = saved.accountName;
    bankName = saved.bankName;
    bankCode = String(saved.providerBankCodes?.[provider] || "").trim();
    if (!bankCode) throw new AppError(`The saved company bank account has no ${provider} bank code. Update the saved bank profile with this provider's bank code or enter a destination manually.`, 409, { code: "PAYOUT_PROVIDER_BANK_CODE_MISSING" });
  }
  if (!/^\d{10}$/.test(accountNumber) || !/^[A-Za-z0-9_-]{1,32}$/.test(bankCode)) throw new AppError("Enter a valid 10-digit account number and the selected provider's bank code.", 400, { code: "PAYOUT_DESTINATION_INVALID" });

  if (provider === "MONNIFY") {
    const resolved = await monnifyService.validateAccount(companyId, accountNumber, bankCode);
    return { accountNumber, accountName: resolved.accountName, bankName: resolved.bankName || bankName, bankCode: resolved.bankCode };
  }
  if (provider === "PAYSTACK") {
    const connection = await prisma.companyPaystackConnection.findUnique({ where: { companyId } });
    if (!connection?.isActive) throw new AppError("Connect this company's Paystack account before using Paystack withdrawals.", 409, { code: "PAYSTACK_COMPANY_NOT_CONNECTED" });
    const banks = await companyPaystackService.listBanks(companyId);
    const bank = banks.find((item) => String(item.code) === bankCode);
    if (!bank) throw new AppError("The selected bank code is not in this company's Paystack bank directory. Reload the bank list.", 400, { code: "PAYSTACK_BANK_CODE_NOT_IN_DIRECTORY" });
    const response = await companyPaystackEndpoints.resolveAccount(connection, accountNumber, bankCode);
    const data = response?.data || {};
    const resolvedName = String(data.account_name || data.accountName || "").trim();
    const resolvedNumber = String(data.account_number || data.accountNumber || accountNumber).trim();
    if (resolvedName.length < 2 || resolvedNumber !== accountNumber) throw new AppError("Paystack did not return a matching verified destination account.", 422, { code: "PAYOUT_ACCOUNT_VERIFICATION_FAILED" });
    return { accountNumber, accountName: resolvedName, bankName: bank.name || bankName, bankCode };
  }
  if (provider === "FLUTTERWAVE") {
    const directory = await getBankDirectory();
    const bank = directory.providers?.FLUTTERWAVE?.banks?.find((item) => String(item.code) === bankCode);
    if (!bank) throw new AppError("The selected bank code is not in Flutterwave's bank directory. Reload the bank list.", 400, { code: "FLUTTERWAVE_BANK_CODE_NOT_IN_DIRECTORY" });
    const resolved = await resolveFlutterwavePayoutBankAccount({ accountNumber, bankCode });
    return { accountNumber, accountName: String(resolved.account_name), bankName: bank.name || bankName, bankCode };
  }
  throw new AppError("Unsupported payout provider.", 400, { code: "PAYOUT_PROVIDER_INVALID" });
}

export async function createWalletWithdrawal(companyId, userId, input) {
  const provider = String(input.provider || "").toUpperCase();
  if (!["MONNIFY", "PAYSTACK", "FLUTTERWAVE"].includes(provider)) throw new AppError("Choose Monnify, Paystack or Flutterwave.", 400, { code: "PAYOUT_PROVIDER_INVALID" });
  const amount = moneyNumber(input.amount);
  if (!Number.isFinite(amount) || amount <= 0 || Math.round(amount * 100) !== amount * 100) throw new AppError("Enter a valid positive amount with no more than two decimal places.", 400, { code: "PAYOUT_AMOUNT_INVALID" });
  const existing = await prisma.walletWithdrawal.findUnique({ where: { companyId_idempotencyKey: { companyId, idempotencyKey: input.idempotencyKey } } });
  if (existing) {
    let requestedAccountNumber = String(input.accountNumber || "").trim();
    let requestedBankCode = String(input.bankCode || "").trim();
    if (!requestedAccountNumber) {
      const saved = await prisma.companyPayoutBankAccount.findUnique({ where: { companyId } });
      if (saved) {
        requestedAccountNumber = decryptPayoutAccountNumber(saved.accountNumberCiphertext);
        requestedBankCode = String(saved.providerBankCodes?.[provider] || "").trim();
      }
    }
    const sameRequest = existing.provider === provider
      && moneyNumber(existing.amount) === amount
      && requestedAccountNumber === decryptPayoutAccountNumber(existing.destinationAccountCiphertext)
      && requestedBankCode === existing.destinationBankCode
      && String(input.reason || "").trim() === existing.reason;
    if (!sameRequest) throw new AppError("This idempotency key was already used for a different provider, amount, destination or reason. Use a new key for a new withdrawal.", 409, { code: "PAYOUT_IDEMPOTENCY_KEY_REUSED" });
    return { withdrawal: safeWithdrawal(existing), duplicate: true };
  }
  const destination = await resolveWithdrawalDestination(companyId, provider, input);
  const row = await prisma.walletWithdrawal.create({
    data: {
      companyId, provider, amount: amount.toFixed(2), reference: newReference(), idempotencyKey: input.idempotencyKey,
      destinationAccountCiphertext: encryptPayoutAccountNumber(destination.accountNumber),
      destinationAccountLast4: destination.accountNumber.slice(-4), destinationAccountName: destination.accountName,
      destinationBankName: destination.bankName || input.bankName || "Selected bank", destinationBankCode: destination.bankCode,
      narration: String(input.narration || `Company wallet withdrawal`).trim().slice(0, 80),
      reason: String(input.reason || "").trim(), requestedByUserId: userId,
    },
  });
  await prisma.auditLog.create({ data: { companyId, userId, action: "CREATE", module: "wallet", resource: "withdrawal", resourceId: row.id, description: "Created a provider-backed company wallet withdrawal request.", metadata: { provider, amount: amount.toFixed(2), reference: row.reference, destinationBankName: row.destinationBankName, destinationAccountLast4: row.destinationAccountLast4 } } });
  return { withdrawal: safeWithdrawal(row), duplicate: false, message: "Withdrawal request created. A different authorized user must approve it before the provider is instructed to send money." };
}

export async function listWalletWithdrawals(companyId, { page = 1, limit = 20, status, provider } = {}) {
  const where = { companyId, ...(status ? { status } : {}), ...(provider ? { provider } : {}) };
  const [rows, total] = await Promise.all([
    prisma.walletWithdrawal.findMany({ where, orderBy: { createdAt: "desc" }, skip: (page - 1) * limit, take: limit }),
    prisma.walletWithdrawal.count({ where }),
  ]);
  return { items: rows.map(safeWithdrawal), meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) } };
}

export async function rejectWalletWithdrawal(companyId, reviewerId, id, reason) {
  const row = await prisma.walletWithdrawal.findFirst({ where: { id, companyId } });
  if (!row) throw new AppError("Withdrawal request not found.", 404, { code: "PAYOUT_WITHDRAWAL_NOT_FOUND" });
  if (row.requestedByUserId === reviewerId) throw new AppError("The person who requested a withdrawal cannot review their own request.", 403, { code: "PAYOUT_MAKER_CHECKER_REQUIRED" });
  if (row.status !== "PENDING_APPROVAL") throw new AppError("Only pending withdrawal requests can be rejected.", 409, { code: "PAYOUT_WITHDRAWAL_NOT_PENDING" });
  const updated = await prisma.walletWithdrawal.update({ where: { id }, data: { status: "REJECTED", reviewedByUserId: reviewerId, reviewNote: String(reason || "").trim(), completedAt: new Date() } });
  await prisma.auditLog.create({ data: { companyId, userId: reviewerId, action: "REJECT", module: "wallet", resource: "withdrawal", resourceId: id, description: "Rejected a company wallet withdrawal request.", metadata: { provider: row.provider, amount: String(row.amount), reference: row.reference, reason: String(reason || "").trim() } } });
  return safeWithdrawal(updated);
}

export async function approveWalletWithdrawal(companyId, reviewerId, id, reviewNote = "") {
  const row = await prisma.walletWithdrawal.findFirst({ where: { id, companyId } });
  if (!row) throw new AppError("Withdrawal request not found.", 404, { code: "PAYOUT_WITHDRAWAL_NOT_FOUND" });
  if (row.requestedByUserId === reviewerId) throw new AppError("The person who requested a withdrawal cannot approve their own request.", 403, { code: "PAYOUT_MAKER_CHECKER_REQUIRED" });
  if (row.status !== "PENDING_APPROVAL") throw new AppError("This withdrawal is no longer awaiting approval.", 409, { code: "PAYOUT_WITHDRAWAL_NOT_PENDING" });

  const source = await getProviderSourceBalance(companyId, row.provider);
  const estimatedFee = row.provider === "FLUTTERWAVE" ? moneyNumber((await getFlutterwaveTransferFee(Number(row.amount))).fee) : 0;
  const claim = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`ems-wallet-withdrawal:${companyId}:${row.provider}`}))`;
    const current = await tx.walletWithdrawal.findFirst({ where: { id, companyId } });
    if (!current || current.status !== "PENDING_APPROVAL") throw new AppError("This withdrawal was already reviewed or submitted.", 409, { code: "PAYOUT_WITHDRAWAL_ALREADY_CLAIMED" });
    const reserved = await tx.walletWithdrawal.aggregate({
      where: { companyId, provider: row.provider, status: { in: ACTIVE_WITHDRAWAL_STATUSES }, id: { not: id } },
      _sum: { amount: true, estimatedFee: true },
    });
    const reservedAmount = moneyNumber(reserved._sum.amount || 0) + moneyNumber(reserved._sum.estimatedFee || 0);
    const availableAfterReservations = Math.max(0, moneyNumber(source.balance - reservedAmount));
    const requiredAmount = moneyNumber(current.amount) + estimatedFee;
    if (requiredAmount > availableAfterReservations) {
      throw new AppError(`Insufficient live ${row.provider} payout balance after pending withdrawals and fees. Available: NGN ${availableAfterReservations.toFixed(2)}.`, 409, { code: "PAYOUT_INSUFFICIENT_PROVIDER_BALANCE", details: { provider: row.provider, liveBalance: source.balance, reservedAmount, estimatedFee, available: availableAfterReservations, required: requiredAmount } });
    }
    const updated = await tx.walletWithdrawal.update({ where: { id }, data: { status: "PROCESSING", estimatedFee: estimatedFee.toFixed(2), reviewedByUserId: reviewerId, reviewNote: String(reviewNote || "").trim() || null, submittedAt: new Date() } });
    return updated;
  }, { isolationLevel: "Serializable" });

  await prisma.auditLog.create({ data: { companyId, userId: reviewerId, action: "APPROVE", module: "wallet", resource: "withdrawal", resourceId: id, description: "Approved and submitted a company wallet withdrawal to the selected provider.", metadata: { provider: row.provider, amount: String(row.amount), reference: row.reference, destinationBankName: row.destinationBankName, destinationAccountLast4: row.destinationAccountLast4 } } });
  const accountNumber = decryptPayoutAccountNumber(claim.destinationAccountCiphertext);
  try {
    let response;
    let providerTransferId = null;
    let providerStatus = "PROCESSING";
    if (row.provider === "MONNIFY") {
      const connection = await prisma.companyMonnifyConnection.findUnique({ where: { companyId } });
      if (!connection?.isActive) throw new AppError("Monnify connection is inactive.", 409, { code: "MONNIFY_NOT_CONNECTED" });
      response = await monnifyEndpoints.submitSingle(connection, {
        amount: Number(row.amount), reference: row.reference, narration: row.narration,
        destinationBankCode: row.destinationBankCode, destinationAccountNumber: accountNumber,
        destinationAccountName: row.destinationAccountName, currency: "NGN", sourceAccountNumber: connection.sourceAccountNumber,
      });
      const data = response?.responseBody || response || {};
      const status = String(data.status || data.transactionStatus || "").toUpperCase();
      providerStatus = status === "PENDING_AUTHORIZATION" || status === "OTP_EMAIL_DISPATCH_FAILED" ? "AWAITING_AUTHORIZATION" : status === "SUCCESS" || status === "SUCCESSFUL" ? "SUCCESSFUL" : status === "FAILED" ? "FAILED" : "PROCESSING";
      providerTransferId = data.transactionReference || null;
    } else if (row.provider === "PAYSTACK") {
      const connection = await prisma.companyPaystackConnection.findUnique({ where: { companyId } });
      if (!connection?.isActive) throw new AppError("Company Paystack connection is inactive.", 409, { code: "PAYSTACK_COMPANY_NOT_CONNECTED" });
      const recipient = await companyPaystackEndpoints.createRecipient(connection, {
        type: "nuban", name: row.destinationAccountName, account_number: accountNumber,
        bank_code: row.destinationBankCode, currency: "NGN",
      });
      const recipientCode = recipient?.data?.recipient_code;
      if (!recipientCode) throw new AppError("Paystack did not return a transfer recipient code.", 502, { code: "PAYSTACK_RECIPIENT_CREATE_FAILED" });
      response = await companyPaystackEndpoints.initiateSingle(connection, {
        source: "balance", amount: Math.round(Number(row.amount) * 100), recipient: recipientCode,
        reference: row.reference, reason: row.reason.slice(0, 100), currency: "NGN",
      });
      const data = response?.data || {};
      providerStatus = String(data.status || "pending").toLowerCase() === "otp" ? "AWAITING_AUTHORIZATION" : String(data.status || "").toLowerCase() === "success" ? "PROCESSING" : "PROCESSING";
      providerTransferId = data.transfer_code || data.id || null;
      response = { ...response, _emsTransferCode: data.transfer_code || null };
    } else {
      const company = await prisma.company.findUnique({ where: { id: companyId }, select: { flutterwavePayoutAccountReference: true } });
      if (!company?.flutterwavePayoutAccountReference) throw new AppError("Flutterwave payout subaccount is not configured.", 409, { code: "FLUTTERWAVE_PAYOUT_WALLET_REQUIRED" });
      response = await initiateFlutterwaveTransfer({ amount: Number(row.amount), accountNumber, bankCode: row.destinationBankCode, accountName: row.destinationAccountName, reference: row.reference, narration: row.narration, debitSubaccount: company.flutterwavePayoutAccountReference });
      const data = response?.data || {};
      providerStatus = ["SUCCESSFUL", "SUCCESS", "COMPLETED"].includes(String(data.status || "").toUpperCase()) ? "SUCCESSFUL" : ["FAILED", "REVERSED"].includes(String(data.status || "").toUpperCase()) ? "FAILED" : "PROCESSING";
      providerTransferId = data.id == null ? null : String(data.id);
    }
    const providerFee = Number(response?.data?.fee ?? response?.responseBody?.fee ?? response?.fee ?? estimatedFee);
    const updated = await prisma.walletWithdrawal.update({
      where: { id }, data: {
        status: providerStatus, providerStatus: String(response?.data?.status || response?.responseBody?.status || response?.status || providerStatus),
        ...(Number.isFinite(providerFee) && providerFee >= 0 ? { estimatedFee: providerFee.toFixed(2) } : {}),
        providerTransferId, providerResponse: safeProviderResponse(response, { transferCode: response?._emsTransferCode }),
        ...(providerStatus === "SUCCESSFUL" || providerStatus === "FAILED" ? { completedAt: new Date() } : {}),
      },
    });
    return safeWithdrawal(updated);
  } catch (error) {
    const uncertain = Number(error?.statusCode || error?.response?.status || 0) >= 500 || error?.code === "ECONNABORTED" || error?.code === "ETIMEDOUT" || !error?.statusCode;
    const updated = await prisma.walletWithdrawal.update({ where: { id }, data: {
      status: uncertain ? "REQUIRES_REVIEW" : "FAILED",
      providerStatus: uncertain ? "SUBMISSION_OUTCOME_UNKNOWN" : "REJECTED",
      failureReason: String(error?.message || "Provider transfer request failed.").replace(accountNumber, `••••${claim.destinationAccountLast4}`).slice(0, 500),
      providerResponse: error?.details?.providerResponse ? safeProviderResponse(error.details.providerResponse) : undefined,
      ...(uncertain ? {} : { completedAt: new Date() }),
    } });
    if (uncertain) return { ...safeWithdrawal(updated), warning: "The provider submission outcome is uncertain. Do not submit another withdrawal. Refresh this exact reference or check the provider dashboard." };
    throw new AppError(error?.message || "Provider rejected the withdrawal.", error?.statusCode || 502, { code: error?.code || "PAYOUT_PROVIDER_TRANSFER_FAILED", details: { withdrawal: safeWithdrawal(updated) } });
  }
}

export async function authorizeWalletWithdrawal(companyId, reviewerId, id, otp) {
  const row = await prisma.walletWithdrawal.findFirst({ where: { id, companyId } });
  if (!row) throw new AppError("Withdrawal request not found.", 404, { code: "PAYOUT_WITHDRAWAL_NOT_FOUND" });
  if (row.status !== "AWAITING_AUTHORIZATION") throw new AppError("This withdrawal is not awaiting provider OTP authorization.", 409, { code: "PAYOUT_WITHDRAWAL_NOT_AWAITING_OTP" });
  try {
    if (row.provider === "MONNIFY") {
      const connection = await prisma.companyMonnifyConnection.findUnique({ where: { companyId } });
      await monnifyEndpoints.authorizeSingle(connection, row.reference, otp);
    } else if (row.provider === "PAYSTACK") {
      const connection = await prisma.companyPaystackConnection.findUnique({ where: { companyId } });
      const transferCode = row.providerResponse?.transferCode;
      if (!transferCode) throw new AppError("Paystack transfer authorization code is missing. This request requires provider reconciliation.", 409, { code: "PAYSTACK_TRANSFER_CODE_MISSING" });
      await companyPaystackEndpoints.finalizeTransfer(connection, transferCode, otp);
    } else {
      throw new AppError("Flutterwave does not use the EMS OTP authorization endpoint for this transfer.", 400, { code: "PAYOUT_OTP_UNSUPPORTED" });
    }
  } catch (error) {
    const uncertain = Number(error?.statusCode || error?.response?.status || 0) >= 500 || ["ECONNABORTED", "ETIMEDOUT"].includes(error?.code) || !error?.statusCode;
    if (uncertain) {
      await prisma.walletWithdrawal.update({ where: { id }, data: { status: "REQUIRES_REVIEW", providerStatus: "OTP_SUBMISSION_OUTCOME_UNKNOWN", failureReason: String(error?.message || "OTP authorization outcome is unknown.").slice(0, 500) } });
      throw new AppError("The provider's OTP authorization response is uncertain. Do not submit another transfer or repeat the request; refresh this exact withdrawal reference first.", 409, { code: "PAYOUT_OTP_OUTCOME_UNKNOWN" });
    }
    throw error;
  }
  const updated = await prisma.walletWithdrawal.update({ where: { id }, data: { status: "PROCESSING", providerStatus: "OTP_ACCEPTED", reviewedByUserId: reviewerId } });
  await prisma.auditLog.create({ data: { companyId, userId: reviewerId, action: "UPDATE", module: "wallet", resource: "withdrawal", resourceId: id, description: "Submitted provider OTP authorization for a wallet withdrawal.", metadata: { provider: row.provider, reference: row.reference } } });
  return safeWithdrawal(updated);
}

const normalizedProviderStatus = (value) => {
  const status = String(value || "").toUpperCase();
  if (["SUCCESS", "SUCCESSFUL", "COMPLETED", "PAID"].includes(status)) return "SUCCESSFUL";
  if (["REVERSED", "REVERSE"].includes(status)) return "REVERSED";
  if (["FAILED", "FAILURE", "CANCELLED", "CANCELED"].includes(status)) return "FAILED";
  if (["PENDING_AUTHORIZATION", "OTP", "OTP_REQUIRED"].includes(status)) return "AWAITING_AUTHORIZATION";
  return "PROCESSING";
};

export async function refreshWalletWithdrawal(companyId, id) {
  const row = await prisma.walletWithdrawal.findFirst({ where: { id, companyId } });
  if (!row) throw new AppError("Withdrawal request not found.", 404, { code: "PAYOUT_WITHDRAWAL_NOT_FOUND" });
  if (["PENDING_APPROVAL", "REJECTED", "SUCCESSFUL", "FAILED", "REVERSED"].includes(row.status)) return safeWithdrawal(row);
  let response;
  if (row.provider === "MONNIFY") {
    const connection = await prisma.companyMonnifyConnection.findUnique({ where: { companyId } });
    response = await monnifyEndpoints.singleStatus(connection, row.reference);
  } else if (row.provider === "PAYSTACK") {
    const connection = await prisma.companyPaystackConnection.findUnique({ where: { companyId } });
    response = await companyPaystackEndpoints.verifyTransfer(connection, row.reference);
  } else {
    if (!row.providerTransferId) throw new AppError("Flutterwave has not returned a transfer ID. Check the exact reference in the Flutterwave dashboard before retrying.", 409, { code: "FLUTTERWAVE_TRANSFER_ID_MISSING" });
    response = await verifyFlutterwaveTransfer(row.providerTransferId);
  }
  const data = response?.data || response?.responseBody || response || {};
  const status = normalizedProviderStatus(data.status || data.transactionStatus || data.transfer_status);
  const updated = await prisma.walletWithdrawal.update({ where: { id }, data: {
    status, providerStatus: String(data.status || data.transactionStatus || data.transfer_status || status),
    providerResponse: safeProviderResponse(response),
    ...(status === "SUCCESSFUL" || status === "FAILED" || status === "REVERSED" ? { completedAt: new Date() } : {}),
    ...(status === "FAILED" || status === "REVERSED" ? { failureReason: String(data.complete_message || data.message || `Provider reported ${status.toLowerCase()}.`).slice(0, 500) } : {}),
  } });
  if (updated.status !== row.status) await prisma.auditLog.create({ data: { companyId, userId: null, action: updated.status === "SUCCESSFUL" ? "APPROVE" : updated.status === "FAILED" ? "REJECT" : "UPDATE", module: "wallet", resource: "withdrawal", resourceId: id, description: "Reconciled company wallet withdrawal status with the provider.", metadata: { provider: row.provider, reference: row.reference, previousStatus: row.status, status: updated.status, providerStatus: updated.providerStatus } } });
  return safeWithdrawal(updated);
}


export async function processWalletWithdrawalWebhook(providerInput, payload) {
  const provider = String(providerInput || "").toUpperCase();
  const data = payload?.data || payload?.transfer || {};
  const reference = String(data.reference || data.tx_ref || "").trim();
  const transferId = data.id == null ? String(data.transfer_id || "") : String(data.id);
  if (!reference && !transferId) return { matched: false, processed: false };
  const row = await prisma.walletWithdrawal.findFirst({
    where: { provider, OR: [ ...(reference ? [{ reference }] : []), ...(transferId ? [{ providerTransferId: transferId }] : []) ] },
  });
  if (!row) return { matched: false, processed: false };
  const eventType = String(payload?.event || payload?.type || "").toLowerCase();
  if (["FAILED", "REVERSED"].includes(row.status) || (row.status === "SUCCESSFUL" && !eventType.includes("reversed"))) return { matched: true, processed: false, duplicate: true, status: row.status };
  if (provider !== "FLUTTERWAVE") return { matched: false, processed: false };
  if (!transferId && !row.providerTransferId) throw new AppError("Flutterwave withdrawal webhook did not include a transfer ID; the exact reference requires manual reconciliation.", 409, { code: "FLUTTERWAVE_WITHDRAWAL_WEBHOOK_ID_MISSING" });
  const verified = await verifyFlutterwaveTransfer(transferId || row.providerTransferId);
  const verifiedData = verified?.data || {};
  if (reference && String(verifiedData.reference || "") !== reference) throw new AppError("Flutterwave withdrawal verification reference does not match the webhook.", 409, { code: "FLUTTERWAVE_WITHDRAWAL_WEBHOOK_REFERENCE_MISMATCH" });
  const status = normalizedProviderStatus(verifiedData.status || verifiedData.transfer_status);
  if (row.status === "SUCCESSFUL" && status !== "REVERSED") return { matched: true, processed: false, duplicate: true, status: row.status };
  const updated = await prisma.walletWithdrawal.update({ where: { id: row.id }, data: {
    status,
    providerStatus: String(verifiedData.status || status),
    providerTransferId: transferId || row.providerTransferId,
    providerResponse: safeProviderResponse(verified),
    ...(Number.isFinite(Number(verifiedData.fee)) && Number(verifiedData.fee) >= 0 ? { estimatedFee: Number(verifiedData.fee).toFixed(2) } : {}),
    ...(status === "SUCCESSFUL" || status === "FAILED" || status === "REVERSED" ? { completedAt: new Date() } : {}),
    ...(status === "FAILED" || status === "REVERSED" ? { failureReason: String(verifiedData.complete_message || verifiedData.message || `Provider reported ${status.toLowerCase()}.`).slice(0, 500) } : {}),
  } });
  await prisma.auditLog.create({ data: { companyId: row.companyId, userId: null, action: status === "SUCCESSFUL" ? "APPROVE" : status === "FAILED" || status === "REVERSED" ? "REJECT" : "UPDATE", module: "wallet", resource: "withdrawal", resourceId: row.id, description: "Reconciled Flutterwave wallet withdrawal from a signed provider webhook and transfer verification.", metadata: { provider, reference: row.reference, previousStatus: row.status, status, providerStatus: updated.providerStatus } } });
  return { matched: true, processed: true, status, reference: row.reference };
}
