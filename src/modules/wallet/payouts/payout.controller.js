import * as service from "./payout.service.js";
import { saveCompanyPayoutBankAccountSchema, payoutBankQuerySchema, createWalletWithdrawalSchema, walletWithdrawalListSchema, walletWithdrawalReviewSchema, walletWithdrawalOtpSchema, walletWithdrawalRejectSchema } from "./payout.validation.js";

const companyId = (req) => req.tenant?.companyId || req.user?.companyId;
const success = (res, data, status = 200) => res.status(status).json({ success: true, data });

export const getSources = async (req, res) => success(res, await service.getPayoutSources(companyId(req)));
export const getBankAccount = async (req, res) => success(res, await service.getCompanyPayoutBankAccount(companyId(req)));
export const saveBankAccount = async (req, res) => {
  const input = saveCompanyPayoutBankAccountSchema.parse(req.body);
  return success(res, await service.saveCompanyPayoutBankAccount(companyId(req), req.user?.userId || req.user?.id, input));
};
export const getBanks = async (req, res) => {
  const { provider } = payoutBankQuerySchema.parse(req.query);
  return success(res, await service.getPayoutBanks(companyId(req), provider));
};

export const listWithdrawals = async (req, res) => {
  const query = walletWithdrawalListSchema.parse(req.query);
  return success(res, await service.listWalletWithdrawals(companyId(req), query));
};
export const createWithdrawal = async (req, res) => {
  const input = createWalletWithdrawalSchema.parse(req.body);
  const result = await service.createWalletWithdrawal(companyId(req), req.user?.userId || req.user?.id, input);
  return success(res, result, result.duplicate ? 200 : 201);
};
export const approveWithdrawal = async (req, res) => {
  const input = walletWithdrawalReviewSchema.parse(req.body || {});
  return success(res, await service.approveWalletWithdrawal(companyId(req), req.user?.userId || req.user?.id, req.params.id, input.reviewNote));
};
export const rejectWithdrawal = async (req, res) => {
  const input = walletWithdrawalRejectSchema.parse(req.body || {});
  return success(res, await service.rejectWalletWithdrawal(companyId(req), req.user?.userId || req.user?.id, req.params.id, input.reason));
};
export const authorizeWithdrawal = async (req, res) => {
  const input = walletWithdrawalOtpSchema.parse(req.body);
  return success(res, await service.authorizeWalletWithdrawal(companyId(req), req.user?.userId || req.user?.id, req.params.id, input.otp));
};
export const refreshWithdrawal = async (req, res) => success(res, await service.refreshWalletWithdrawal(companyId(req), req.params.id));
