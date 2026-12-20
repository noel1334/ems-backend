import crypto from "node:crypto";
import Decimal from "decimal.js";
import { Prisma } from "@prisma/client";
import prisma from "../../config/database.js";
import AppError from "../../common/errors/AppError.js";
import { writeAudit } from "../../common/utils/audit.js";
import * as repository from "./wallet.repository.js";
import { DEFAULT_WALLET_CURRENCY, WALLET_TRANSACTION_STATUS } from "./wallet.constants.js";
import { normalizeWalletAccount } from "./wallet.utils.js";
import { mapWalletTransaction } from "./wallet.mapper.js";

const money = (value) => new Decimal(value).toDecimalPlaces(2);
const dbDecimal = (value) => new Prisma.Decimal(money(value).toFixed(2));
const accountField = (account) => account === "PAYSTACK" ? "paystackBalance" : account === "MONNIFY" ? "monnifyBalance" : "balance";
const newReference = () => `WALLET-ADJ-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(8).toString("hex").toUpperCase()}`;

const mapAdjustment = (row, ledgerEntry = null) => ({
  id: row.id,
  walletId: row.walletId,
  account: row.account,
  direction: row.direction,
  status: row.status,
  amount: money(row.amount).toFixed(2),
  reason: row.reason,
  reference: row.reference,
  requestedByUserId: row.requestedByUserId,
  reviewedByUserId: row.reviewedByUserId || null,
  reviewNote: row.reviewNote || null,
  reviewedAt: row.reviewedAt?.toISOString?.() || null,
  createdAt: row.createdAt?.toISOString?.() || null,
  updatedAt: row.updatedAt?.toISOString?.() || null,
  ledgerEntry: ledgerEntry ? mapWalletTransaction(ledgerEntry) : undefined,
});

const requireContext = (companyId, actorUserId) => {
  if (!companyId) throw new AppError("A company context is required.", 403, { code: "WALLET_COMPANY_CONTEXT_REQUIRED" });
  if (!actorUserId) throw new AppError("An authenticated user is required.", 401, { code: "WALLET_ACTOR_REQUIRED" });
};

const getScopedAdjustment = async (tx, companyId, id) => tx.walletAdjustmentRequest.findFirst({
  where: { id, wallet: { companyId } },
});

export const createWalletAdjustmentRequest = async (companyId, actorUserId, input) => {
  requireContext(companyId, actorUserId);
  const amount = money(input.amount);
  if (!amount.isFinite() || !amount.isPositive() || amount.greaterThan("9999999999999999.99") || new Decimal(input.amount).decimalPlaces() > 2) {
    throw new AppError("Adjustment amount must be positive, within the wallet's supported limit, and have at most two decimal places.", 400, { code: "INVALID_WALLET_ADJUSTMENT_AMOUNT" });
  }
  const account = normalizeWalletAccount(input.account);
  if (account !== "GENERAL") {
    throw new AppError("Manual adjustments are restricted to the GENERAL internal wallet. Paystack and Monnify payroll allocations cannot be adjusted manually.", 403, { code: "WALLET_PROVIDER_ALLOCATION_PROTECTED" });
  }
  const direction = String(input.direction || "").toUpperCase();
  const reason = String(input.reason || "").trim();
  if (!["CREDIT", "DEBIT"].includes(direction)) throw new AppError("Adjustment direction must be CREDIT or DEBIT.", 400);
  if (reason.length < 8) throw new AppError("Provide a clear reason with at least 8 characters.", 400);

  return prisma.$transaction(async (tx) => {
    const wallet = await repository.findOrCreateWallet(companyId, DEFAULT_WALLET_CURRENCY, tx);
    if (!wallet) throw new AppError("Company wallet could not be created.", 500);

    if (input.idempotencyKey) {
      const existing = await tx.walletAdjustmentRequest.findFirst({
        where: { walletId: wallet.id, idempotencyKey: input.idempotencyKey },
      });
      if (existing) {
        const matches = existing.requestedByUserId === actorUserId
          && existing.account === account
          && existing.direction === direction
          && money(existing.amount).equals(amount)
          && existing.reason === reason;
        if (!matches) throw new AppError("This idempotency key was already used for a different adjustment request.", 409, { code: "WALLET_ADJUSTMENT_IDEMPOTENCY_CONFLICT" });
        return { duplicate: true, adjustment: mapAdjustment(existing) };
      }
    }

    const adjustment = await tx.walletAdjustmentRequest.create({
      data: {
        walletId: wallet.id, account, direction, amount: dbDecimal(amount), reason,
        reference: newReference(), idempotencyKey: input.idempotencyKey || null,
        requestedByUserId: actorUserId,
      },
    });
    await writeAudit(tx, {
      companyId, actorUserId, action: "CREATE", module: "wallet", resource: "wallet_adjustment_request",
      resourceId: adjustment.id, metadata: { reference: adjustment.reference, account, direction, amount: amount.toFixed(2), reason },
    });
    return { duplicate: false, adjustment: mapAdjustment(adjustment) };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
};

export const listWalletAdjustmentRequests = async (companyId, { page = 1, limit = 20, status } = {}) => {
  if (!companyId) throw new AppError("A company context is required.", 403, { code: "WALLET_COMPANY_CONTEXT_REQUIRED" });
  const where = { wallet: { companyId }, ...(status ? { status } : {}) };
  const skip = (page - 1) * limit;
  const [rows, total] = await Promise.all([
    prisma.walletAdjustmentRequest.findMany({ where, orderBy: { createdAt: "desc" }, skip, take: limit }),
    prisma.walletAdjustmentRequest.count({ where }),
  ]);
  return { items: rows.map((row) => mapAdjustment(row)), pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
};

export const approveWalletAdjustmentRequest = async (companyId, actorUserId, id, reviewNote) => {
  requireContext(companyId, actorUserId);
  return prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw`SELECT ar."id" FROM "wallet_adjustment_requests" ar INNER JOIN "wallets" w ON w."id" = ar."walletId" WHERE ar."id" = ${id} AND w."companyId" = ${companyId} FOR UPDATE OF ar`;
    if (!locked.length) throw new AppError("Wallet adjustment request not found.", 404);
    const request = await getScopedAdjustment(tx, companyId, id);
    if (!request) throw new AppError("Wallet adjustment request not found.", 404);
    if (request.requestedByUserId === actorUserId) throw new AppError("A different authorised user must approve this adjustment.", 409, { code: "WALLET_ADJUSTMENT_SELF_APPROVAL_BLOCKED" });
    if (request.status === "APPROVED" && request.ledgerEntryId) {
      const existingEntry = await tx.walletLedgerEntry.findUnique({ where: { id: request.ledgerEntryId } });
      return { duplicate: true, adjustment: mapAdjustment(request, existingEntry) };
    }
    if (request.status !== "PENDING") throw new AppError(`This adjustment is already ${request.status.toLowerCase()}.`, 409, { code: "WALLET_ADJUSTMENT_NOT_PENDING" });
    if (request.account !== "GENERAL") throw new AppError("Manual adjustments cannot change Paystack or Monnify payroll allocations.", 403, { code: "WALLET_PROVIDER_ALLOCATION_PROTECTED" });

    const wallet = await repository.lockWallet(companyId, tx);
    if (!wallet) throw new AppError("Company wallet could not be locked.", 500);
    if (!wallet.isActive) throw new AppError("Company wallet is inactive. Reactivate it before approving an adjustment.", 409, { code: "WALLET_INACTIVE" });

    const field = accountField(request.account);
    const before = money(wallet[field] || 0);
    const amount = money(request.amount);
    const after = request.direction === "CREDIT" ? before.plus(amount) : before.minus(amount);
    if (after.isNegative()) throw new AppError(`Insufficient ${request.account} balance for this debit adjustment.`, 409, { code: "INSUFFICIENT_WALLET_ACCOUNT_BALANCE", details: { available: before.toFixed(2), required: amount.toFixed(2), account: request.account } });

    const metadata = {
      adjustmentRequestId: request.id, direction: request.direction, reason: request.reason,
      requestedByUserId: request.requestedByUserId, approvedByUserId: actorUserId,
    };
    const entry = await repository.createLedgerEntry({
      walletId: wallet.id, type: "ADJUSTMENT", account: request.account, status: WALLET_TRANSACTION_STATUS.COMPLETED,
      amount: dbDecimal(amount), balanceBefore: dbDecimal(before), balanceAfter: dbDecimal(after),
      reference: request.reference, description: `Approved manual wallet ${request.direction.toLowerCase()}: ${request.reason}`, metadata,
    }, tx);
    await repository.updateWalletAccountBalance(wallet.id, request.account, dbDecimal(after), tx);
    const totalBalance = request.account === "GENERAL"
      ? after.plus(money(wallet.paystackBalance || 0)).plus(money(wallet.monnifyBalance || 0))
      : money(wallet.balance || 0).plus(request.account === "PAYSTACK" ? after : money(wallet.paystackBalance || 0)).plus(request.account === "MONNIFY" ? after : money(wallet.monnifyBalance || 0));
    await repository.updateCompanyWalletBalance(companyId, dbDecimal(totalBalance), tx);

    const updated = await tx.walletAdjustmentRequest.update({
      where: { id: request.id },
      data: { status: "APPROVED", reviewedByUserId: actorUserId, reviewNote: reviewNote || null, reviewedAt: new Date(), ledgerEntryId: entry.id },
    });
    await writeAudit(tx, {
      companyId, actorUserId, action: "APPROVE", module: "wallet", resource: "wallet_adjustment_request",
      resourceId: request.id, metadata: { reference: request.reference, ledgerEntryId: entry.id, account: request.account, direction: request.direction, amount: amount.toFixed(2), reviewNote: reviewNote || null },
    });
    return { duplicate: false, adjustment: mapAdjustment(updated, { ...entry, companyId }) };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
};

export const rejectWalletAdjustmentRequest = async (companyId, actorUserId, id, reason) => {
  requireContext(companyId, actorUserId);
  const reviewNote = String(reason || "").trim();
  if (reviewNote.length < 4) throw new AppError("Provide a rejection reason with at least 4 characters.", 400, { code: "WALLET_ADJUSTMENT_REJECTION_REASON_REQUIRED" });
  return prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw`SELECT ar."id" FROM "wallet_adjustment_requests" ar INNER JOIN "wallets" w ON w."id" = ar."walletId" WHERE ar."id" = ${id} AND w."companyId" = ${companyId} FOR UPDATE OF ar`;
    if (!locked.length) throw new AppError("Wallet adjustment request not found.", 404);
    const request = await getScopedAdjustment(tx, companyId, id);
    if (!request) throw new AppError("Wallet adjustment request not found.", 404);
    if (request.requestedByUserId === actorUserId) throw new AppError("A different authorised user must review this adjustment.", 409, { code: "WALLET_ADJUSTMENT_SELF_REVIEW_BLOCKED" });
    if (request.status !== "PENDING") throw new AppError(`This adjustment is already ${request.status.toLowerCase()}.`, 409, { code: "WALLET_ADJUSTMENT_NOT_PENDING" });
    const updated = await tx.walletAdjustmentRequest.update({
      where: { id: request.id }, data: { status: "REJECTED", reviewedByUserId: actorUserId, reviewNote, reviewedAt: new Date() },
    });
    await writeAudit(tx, {
      companyId, actorUserId, action: "REJECT", module: "wallet", resource: "wallet_adjustment_request",
      resourceId: request.id, metadata: { reference: request.reference, account: request.account, direction: request.direction, amount: money(request.amount).toFixed(2), reason: request.reason, reviewNote },
    });
    return { duplicate: false, adjustment: mapAdjustment(updated) };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
};
