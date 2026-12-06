import { Router } from "express";
import authenticate from "../../middleware/auth.middleware.js";
import { tenantMiddleware } from "../../middleware/tenant.middleware.js";
import requirePermission, { requireAnyPermission } from "../../middleware/permission.middleware.js";
import * as controller from "./dashboard.controller.js";
const router = Router();
router.use(authenticate, tenantMiddleware);
router.get("/overview", requireAnyPermission(
  ["dashboard", "dashboard", "READ"], ["employees", "employees", "READ"], ["departments", "departments", "READ"],
  ["attendance", "attendance", "READ"], ["leave", "requests", "READ"], ["leave", "requests", "APPROVE"],
  ["payroll", "runs", "READ"], ["biometrics", "biometrics", "READ"], ["scheduling", "generations", "READ"], ["scheduling", "policies", "READ"],
  ["inventory", "inventory", "READ"], ["inventory", "transactions", "READ"], ["inventory", "transactions", "CREATE"], ["inventory", "transactions", "APPROVE"],
  ["wallet", "wallet", "READ"], ["payments", "transactions", "READ"]
), controller.overview);
router.get("/attendance", requirePermission("attendance", "attendance", "READ"), controller.attendance);
router.get("/leave", requirePermission("leave", "requests", "READ"), controller.leave);
router.get("/payroll", requirePermission("payroll", "runs", "READ"), controller.payroll);
router.get("/devices", requirePermission("biometrics", "biometrics", "READ"), controller.devices);
export default router;
