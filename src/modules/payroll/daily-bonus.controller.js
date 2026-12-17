import { getCompanyId } from "./payroll.service.js";
import { getDailyBonusSettings, updateDailyBonusSettings, listDailyBonuses, createDailyBonus, approveDailyBonus, rejectDailyBonus, deleteDailyBonus, listDailyBonusCatalog, createDailyBonusCatalog, updateDailyBonusCatalog, deleteDailyBonusCatalog, assignDailyBonusBatch, updateDailyBonus } from "./daily-bonus.service.js";
const success = (res, data, status = 200) => res.status(status).json({ success: true, data });
export const getSettings = async (req, res) => success(res, await getDailyBonusSettings(getCompanyId(req)));
export const saveSettings = async (req, res) => success(res, await updateDailyBonusSettings(getCompanyId(req), req.user.userId, req.body));
export const list = async (req, res) => success(res, await listDailyBonuses(getCompanyId(req), req.validatedQuery ?? req.query));
export const create = async (req, res) => success(res, await createDailyBonus(getCompanyId(req), req.user.userId, req.body), 201);
export const approve = async (req, res) => success(res, await approveDailyBonus(getCompanyId(req), req.user.userId, req.params.id));
export const reject = async (req, res) => success(res, await rejectDailyBonus(getCompanyId(req), req.user.userId, req.params.id, req.body.reason));
export const remove = async (req, res) => success(res, await deleteDailyBonus(getCompanyId(req), req.user.userId, req.params.id));

export const catalogList = async (req, res) => success(res, await listDailyBonusCatalog(getCompanyId(req), req.query.includeInactive !== "false"));
export const catalogCreate = async (req, res) => success(res, await createDailyBonusCatalog(getCompanyId(req), req.user.userId, req.body), 201);
export const catalogUpdate = async (req, res) => success(res, await updateDailyBonusCatalog(getCompanyId(req), req.user.userId, req.params.id, req.body));
export const catalogRemove = async (req, res) => success(res, await deleteDailyBonusCatalog(getCompanyId(req), req.user.userId, req.params.id));
export const batchAssign = async (req, res) => success(res, await assignDailyBonusBatch(getCompanyId(req), req.user.userId, req.body), 201);
export const update = async (req, res) => success(res, await updateDailyBonus(getCompanyId(req), req.user.userId, req.params.id, req.body));
