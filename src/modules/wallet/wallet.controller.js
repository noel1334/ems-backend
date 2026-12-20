import {
  getWalletDetails,
  getWalletSummaryDetails,
  getWalletTransactions,
  verifyWalletConsistency,
} from "./wallet.service.js";
import { mapWallet, mapWalletTransaction } from "./wallet.mapper.js";
import { createWalletAdjustmentRequest, listWalletAdjustmentRequests, approveWalletAdjustmentRequest, rejectWalletAdjustmentRequest } from "./wallet.adjustment.service.js";

const companyId = (req) => req.tenant?.companyId || req.user?.companyId;
const success = (res, data, status = 200) => res.status(status).json({ success: true, data });

export const getWallet = async (req, res) => success(res, await getWalletDetails(companyId(req)));
export const getTransactions = async (req, res) => {
  const result = await getWalletTransactions(companyId(req), req.validatedQuery ?? req.query);
  return success(res, { transactions: result.transactions.map(mapWalletTransaction), pagination: result.pagination });
};
export const credit = async (_req, res) => res.status(409).json({
  success: false, code: "WALLET_ADJUSTMENT_APPROVAL_REQUIRED",
  message: "Direct wallet credits are disabled. Create a wallet adjustment request and obtain approval from a different authorised user.",
});
export const debit = async (_req, res) => res.status(409).json({
  success: false, code: "WALLET_ADJUSTMENT_APPROVAL_REQUIRED",
  message: "Direct wallet debits are disabled. Create a wallet adjustment request and obtain approval from a different authorised user.",
});
export const listAdjustments = async (req, res) => success(res, await listWalletAdjustmentRequests(companyId(req), req.validatedQuery ?? req.query));
export const createAdjustment = async (req, res) => {
  const result = await createWalletAdjustmentRequest(companyId(req), req.user?.userId || req.user?.id, req.body);
  return success(res, result, result.duplicate ? 200 : 201);
};
export const approveAdjustment = async (req, res) => success(res, await approveWalletAdjustmentRequest(companyId(req), req.user?.userId || req.user?.id, req.params.id, req.body?.reviewNote));
export const rejectAdjustment = async (req, res) => success(res, await rejectWalletAdjustmentRequest(companyId(req), req.user?.userId || req.user?.id, req.params.id, req.body?.reason));
export const walletConsistency = async (req, res) => success(res, await verifyWalletConsistency(companyId(req)));
export const walletSummary = async (req, res) => success(res, mapWallet(await getWalletSummaryDetails(companyId(req))));
