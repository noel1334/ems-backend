import { Router } from "express";

import { authenticate } from "../../middleware/auth.middleware.js";

import { requirePermission } from "../../middleware/permission.middleware.js";

import asyncHandler from "../../common/utils/asyncHandler.js";

import {
  componentSchema,
  componentUpdateSchema,
  employeeSalarySchema,
  listSchema,
  payrollPeriodSchema,
  payrollPeriodActiveSchema,
  payrollPayoutExecutionSchema,
  payrollPayoutPreviewSchema,
  payrollPayoutRetrySchema,
  payrollPayoutFeeReconciliationSchema,
  salaryListSchema,
  salaryStatusSchema,
  structureSchema,
  structureUpdateSchema,
  validate,
} from "./payroll.validators.js";

import * as controller from "./payroll.controller.js";
import * as dailyBonusController from "./daily-bonus.controller.js";
import * as salaryDeductionController from "./salary-deduction.controller.js";
import { salaryDeductionCreateSchema, salaryDeductionBatchSchema, salaryDeductionListSchema, salaryDeductionRejectSchema } from "./salary-deduction.validation.js";
import { dailyBonusSettingsSchema, dailyBonusCreateSchema, dailyBonusListSchema, dailyBonusRejectSchema, dailyBonusCatalogSchema, dailyBonusCatalogUpdateSchema, dailyBonusBatchSchema, dailyBonusUpdateSchema } from "./daily-bonus.validation.js";

const router = Router();

router.use(authenticate);

// Employee salary deductions: separate submission and approval permissions.
router.get("/salary-deductions", requirePermission("payroll", "salary-deductions", "READ"), validate(salaryDeductionListSchema, "query"), asyncHandler(salaryDeductionController.list));
router.post("/salary-deductions", requirePermission("payroll", "salary-deductions", "CREATE"), validate(salaryDeductionCreateSchema), asyncHandler(salaryDeductionController.create));
router.post("/salary-deductions/batch", requirePermission("payroll", "salary-deductions", "CREATE"), validate(salaryDeductionBatchSchema), asyncHandler(salaryDeductionController.batchCreate));
router.patch("/salary-deductions/:id/approve", requirePermission("payroll", "salary-deductions", "APPROVE"), asyncHandler(salaryDeductionController.approve));
router.patch("/salary-deductions/:id/reject", requirePermission("payroll", "salary-deductions", "APPROVE"), validate(salaryDeductionRejectSchema), asyncHandler(salaryDeductionController.reject));
router.delete("/salary-deductions/:id", requirePermission("payroll", "salary-deductions", "UPDATE"), asyncHandler(salaryDeductionController.remove));

// Optional company-level daily bonus policy and employee entries.
router.get("/daily-bonuses/settings", requirePermission("payroll", "daily-bonuses", "READ"), asyncHandler(dailyBonusController.getSettings));
router.put("/daily-bonuses/settings", requirePermission("payroll", "daily-bonuses", "MANAGE"), validate(dailyBonusSettingsSchema), asyncHandler(dailyBonusController.saveSettings));
router.get("/daily-bonuses", requirePermission("payroll", "daily-bonuses", "READ"), validate(dailyBonusListSchema, "query"), asyncHandler(dailyBonusController.list));
router.post("/daily-bonuses", requirePermission("payroll", "daily-bonuses", "CREATE"), validate(dailyBonusCreateSchema), asyncHandler(dailyBonusController.create));
router.patch("/daily-bonuses/:id/approve", requirePermission("payroll", "daily-bonuses", "APPROVE"), asyncHandler(dailyBonusController.approve));
router.patch("/daily-bonuses/:id/reject", requirePermission("payroll", "daily-bonuses", "APPROVE"), validate(dailyBonusRejectSchema), asyncHandler(dailyBonusController.reject));
router.delete("/daily-bonuses/:id", requirePermission("payroll", "daily-bonuses", "UPDATE"), asyncHandler(dailyBonusController.remove));
router.get("/daily-bonuses/catalog", requirePermission("payroll", "daily-bonuses", "READ"), asyncHandler(dailyBonusController.catalogList));
router.post("/daily-bonuses/catalog", requirePermission("payroll", "daily-bonuses", "CREATE"), validate(dailyBonusCatalogSchema), asyncHandler(dailyBonusController.catalogCreate));
router.patch("/daily-bonuses/catalog/:id", requirePermission("payroll", "daily-bonuses", "UPDATE"), validate(dailyBonusCatalogUpdateSchema), asyncHandler(dailyBonusController.catalogUpdate));
router.delete("/daily-bonuses/catalog/:id", requirePermission("payroll", "daily-bonuses", "UPDATE"), asyncHandler(dailyBonusController.catalogRemove));
router.post("/daily-bonuses/batch", requirePermission("payroll", "daily-bonuses", "CREATE"), validate(dailyBonusBatchSchema), asyncHandler(dailyBonusController.batchAssign));
router.patch("/daily-bonuses/:id", requirePermission("payroll", "daily-bonuses", "UPDATE"), validate(dailyBonusUpdateSchema), asyncHandler(dailyBonusController.update));


router.get(
  "/payouts/config",
  requirePermission("payroll", "runs", "READ"),
  asyncHandler(controller.getPayoutConfiguration)
);

/*
                  |--------------------------------------------------------------------------
                  | Payroll Structures
                  |--------------------------------------------------------------------------
                  */

router.get(
  "/structures",
  requirePermission("payroll", "structures", "READ"),
  validate(listSchema, "query"),
  asyncHandler(controller.listPayrollStructures)
);

router.post(
  "/structures",
  requirePermission("payroll", "structures", "CREATE"),
  validate(structureSchema),
  asyncHandler(controller.createPayrollStructure)
);

router.patch(
  "/structures/:id",
  requirePermission("payroll", "structures", "UPDATE"),
  validate(structureUpdateSchema),
  asyncHandler(controller.updatePayrollStructure)
);

// DELETE is a permanent delete only when the structure has no salary history.
router.delete(
  "/structures/:id",
  requirePermission("payroll", "structures", "DELETE"),
  asyncHandler(controller.deletePayrollStructure)
);

router.post(
  "/structures/:structureId/components",
  requirePermission("payroll", "structures", "UPDATE"),
  validate(componentSchema),
  asyncHandler(controller.createComponent)
);

router.patch(
  "/structures/:structureId/components/:componentId",
  requirePermission("payroll", "structures", "UPDATE"),
  validate(componentUpdateSchema),
  asyncHandler(controller.updateComponent)
);

// Keep component history: DELETE deactivates rather than physically removing a row.
router.delete(
  "/structures/:structureId/components/:componentId",
  requirePermission("payroll", "structures", "UPDATE"),
  asyncHandler(controller.deleteComponent)
);

/*
                                                                                                                                                      |--------------------------------------------------------------------------
                                                                                                                                                      | Employee Salaries
                                                                                                                                                      |--------------------------------------------------------------------------
                                                                                                                                                      */

router.get(
  "/salaries",
  requirePermission("payroll", "salaries", "READ"),
  validate(salaryListSchema, "query"),
  asyncHandler(controller.listSalaries)
);

router.patch(
  "/salaries/:id/status",
  requirePermission("payroll", "salaries", "UPDATE"),
  validate(salaryStatusSchema),
  asyncHandler(controller.setSalaryStatus)
);

router.post(
  "/salaries",
  requirePermission("payroll", "salaries", "CREATE"),
  validate(employeeSalarySchema),
  asyncHandler(controller.createSalary)
);

/*
                                                                                                                                                                            |--------------------------------------------------------------------------
                                                                                                                                                                            | Payroll Periods
                                                                                                                                                                            |--------------------------------------------------------------------------
                                                                                                                                                                            */

router.get(
  "/periods",
  requirePermission("payroll", "runs", "READ"),
  validate(listSchema, "query"),
  asyncHandler(controller.listPayrollPeriods)
);

router.post(
  "/periods",
  requirePermission("payroll", "runs", "CREATE"),
  validate(payrollPeriodSchema),
  asyncHandler(controller.createPayrollPeriod)
);

router.patch(
  "/periods/:id",
  requirePermission("payroll", "runs", "UPDATE"),
  validate(payrollPeriodSchema),
  asyncHandler(controller.updatePayrollPeriod)
);

router.delete(
  "/periods/:id",
  requirePermission("payroll", "runs", "DELETE"),
  asyncHandler(controller.deletePayrollPeriod)
);

router.patch(
  "/periods/:id/active",
  requirePermission("payroll", "runs", "UPDATE"),
  validate(payrollPeriodActiveSchema),
  asyncHandler(controller.setPayrollPeriodActive)
);

router.post(
  "/periods/:id/reopen-for-correction",
  requirePermission("payroll", "runs", "APPROVE"),
  asyncHandler(controller.reopenForCorrection)
);

router.get(
  "/periods/:id/adjustments",
  requirePermission("payroll", "runs", "READ"),
  asyncHandler(controller.listPeriodAdjustments)
);

router.post(
  "/periods/:id/adjustments/:adjustmentId/approve",
  requirePermission("payroll", "runs", "APPROVE"),
  asyncHandler(controller.approvePeriodAdjustment)
);

router.get(
  "/periods/:id/disbursements/batch",
  requirePermission("payroll", "runs", "READ"),
  asyncHandler(controller.getPayoutBatch)
);

router.post(
  "/periods/:id/disbursements/preview",
  requirePermission("payroll", "runs", "APPROVE"),
  validate(payrollPayoutPreviewSchema),
  asyncHandler(controller.previewPayoutBatch)
);

router.post(
  "/periods/:id/disbursements/approve",
  requirePermission("payroll", "runs", "APPROVE"),
  asyncHandler(controller.approvePayoutBatch)
);

router.get(
  "/periods/:id/disbursements",
  requirePermission("payroll", "runs", "READ"),
  asyncHandler(controller.listDisbursements)
);

router.post(
  "/periods/:id/disbursements/prepare",
  requirePermission("payroll", "runs", "APPROVE"),
  asyncHandler(controller.prepareDisbursements)
);

// Real-money payout initiation is feature-flagged on the server and requires explicit confirmation.
router.post(
  "/periods/:id/disbursements/execute",
  requirePermission("payroll", "runs", "APPROVE"),
  validate(payrollPayoutExecutionSchema),
  asyncHandler(controller.executeDisbursementPayouts)
);

router.post(
  "/disbursements/:disbursementId/retry",
  requirePermission("payroll", "runs", "APPROVE"),
  validate(payrollPayoutRetrySchema),
  asyncHandler(controller.retryDisbursementPayout)
);

router.post(
  "/disbursements/:disbursementId/verify",
  requirePermission("payroll", "runs", "APPROVE"),
  asyncHandler(controller.verifyDisbursementPayout)
);

router.post(
  "/disbursements/:disbursementId/fee-reconciliation",
  requirePermission("payroll", "runs", "APPROVE"),
  validate(payrollPayoutFeeReconciliationSchema),
  asyncHandler(controller.reconcileDisbursementPayoutFee)
);

router.patch(
  "/disbursements/:disbursementId/status",
  requirePermission("payroll", "runs", "APPROVE"),
  asyncHandler(controller.updateDisbursement)
);

router.get(
  "/periods/:id",
  requirePermission("payroll", "runs", "READ"),
  asyncHandler(controller.getPayrollPeriod)
);

/*
                                                                                                                                                                                                                                                              |--------------------------------------------------------------------------
                                                                                                                                                                                                                                                              | Payroll Processing
                                                                                                                                                                                                                                                              |--------------------------------------------------------------------------
                                                                                                                                                                                                                                                              */

router.post(
  "/periods/:id/calculate",
  requirePermission("payroll", "runs", "UPDATE"),
  asyncHandler(controller.calculate)
);

router.post(
  "/periods/:id/approve",
  requirePermission("payroll", "runs", "APPROVE"),
  asyncHandler(controller.approve)
);

router.post(
  "/periods/:id/finalize",
  requirePermission("payroll", "runs", "APPROVE"),
  asyncHandler(controller.finalize)
);

/*
                                                                                                                                                                                                                                                                                                                          |--------------------------------------------------------------------------
                                                                                                                                                                                                                                                                                                                          | Employee Payroll History
                                                                                                                                                                                                                                                                                                                          |--------------------------------------------------------------------------
                                                                                                                                                                                                                                                                                                                          */

router.get(
  "/employees/:employeeId/history",
  requirePermission("payroll", "payslips", "READ"),
  asyncHandler(controller.employeeHistory)
);

export default router;
