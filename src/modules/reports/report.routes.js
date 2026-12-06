import { Router } from "express";
import authenticate from "../../middleware/auth.middleware.js";
import requirePermission from "../../middleware/permission.middleware.js";
import AppError from "../../common/errors/AppError.js";
import { report } from "./report.controller.js";
import { exportReport } from "./report.export.controller.js";

const router=Router(); router.use(authenticate);
router.get("/export/:type",requirePermission("reports","reports","EXPORT"),exportReport);
const requireReportDatasetPermission = (req, res, next) => {
  const required = {
    attendance: ["attendance", "attendance", "READ"],
    overtime: ["attendance", "attendance", "READ"],
    leave: ["leave", "requests", "READ"],
    payroll: ["payroll", "runs", "READ"],
    employees: ["employees", "employees", "READ"],
  }[String(req.params.type || "").toLowerCase()];
  if (!required) return next(new AppError("Unsupported report type", 400, "UNSUPPORTED_REPORT"));
  return requirePermission(...required)(req, res, next);
};
router.get("/:type",requirePermission("reports","reports","READ"),requireReportDatasetPermission,report);
export default router;
