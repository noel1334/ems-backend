import { Router } from "express";
import { getWallet, getTransactions, credit, debit, listAdjustments, createAdjustment, approveAdjustment, rejectAdjustment, walletConsistency, walletSummary } from "./wallet.controller.js";
import { validateWalletBody, validateWalletQuery, walletTransactionQuerySchema, walletAdjustmentSchema, walletAdjustmentListQuerySchema, walletAdjustmentReviewSchema } from "./wallet.validation.js";
import authenticate from "../../middleware/auth.middleware.js";
import requirePermission from "../../middleware/permission.middleware.js";
import fundingRoutes from "./funding/funding.routes.js";
import payoutRoutes from "./payouts/payout.routes.js";

const router = Router();
router.use(authenticate);
router.use("/funding", fundingRoutes);
router.use("/payouts", payoutRoutes);
router.get("/", requirePermission("wallet", "wallet", "READ"), getWallet);
router.get("/transactions", requirePermission("wallet", "wallet", "READ"), validateWalletQuery(walletTransactionQuerySchema), getTransactions);
// Legacy direct mutation routes return a clear conflict instead of bypassing maker-checker approval.
router.post("/credit", requirePermission("wallet", "wallet", "MANAGE"), credit);
router.post("/debit", requirePermission("wallet", "wallet", "MANAGE"), debit);
router.get("/adjustments", requirePermission("wallet", "wallet", "MANAGE"), validateWalletQuery(walletAdjustmentListQuerySchema), listAdjustments);
router.post("/adjustments", requirePermission("wallet", "wallet", "MANAGE"), validateWalletBody(walletAdjustmentSchema), createAdjustment);
router.post("/adjustments/:id/approve", requirePermission("wallet", "wallet", "MANAGE"), validateWalletBody(walletAdjustmentReviewSchema), approveAdjustment);
router.post("/adjustments/:id/reject", requirePermission("wallet", "wallet", "MANAGE"), validateWalletBody(walletAdjustmentReviewSchema), rejectAdjustment);
router.get("/consistency", requirePermission("wallet", "wallet", "MANAGE"), walletConsistency);
router.get("/summary", requirePermission("wallet", "wallet", "READ"), walletSummary);
export default router;
