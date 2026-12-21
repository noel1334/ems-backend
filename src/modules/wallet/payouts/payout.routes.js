import { Router } from "express";
import authenticate from "../../../middleware/auth.middleware.js";
import requirePermission from "../../../middleware/permission.middleware.js";
import * as controller from "./payout.controller.js";

const router = Router();
router.use(authenticate);
router.get("/sources", requirePermission("wallet", "wallet", "READ"), controller.getSources);
router.get("/bank-account", requirePermission("wallet", "wallet", "READ"), controller.getBankAccount);
router.get("/banks", requirePermission("wallet", "wallet", "MANAGE"), controller.getBanks);
router.put("/bank-account", requirePermission("wallet", "wallet", "MANAGE"), controller.saveBankAccount);
router.get("/withdrawals", requirePermission("wallet", "wallet", "READ"), controller.listWithdrawals);
router.post("/withdrawals", requirePermission("wallet", "wallet", "MANAGE"), controller.createWithdrawal);
router.post("/withdrawals/:id/approve", requirePermission("wallet", "wallet", "MANAGE"), controller.approveWithdrawal);
router.post("/withdrawals/:id/reject", requirePermission("wallet", "wallet", "MANAGE"), controller.rejectWithdrawal);
router.post("/withdrawals/:id/authorize", requirePermission("wallet", "wallet", "MANAGE"), controller.authorizeWithdrawal);
router.post("/withdrawals/:id/refresh", requirePermission("wallet", "wallet", "MANAGE"), controller.refreshWithdrawal);
export default router;
