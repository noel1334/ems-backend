// src/modules/attendance/attendance.routes.js

import { Router } from "express";
import {
    checkInController,
    checkOutController,
    startBreakController,
    endBreakController,
    getAttendanceController,
    listAttendanceController,
    listAttendanceEventsController,
    getEmployeeAttendanceController,
    correctAttendanceController,
    approveAttendanceController,
    bulkAttendanceApprovalController,
    bulkClearAttendanceController,
    createAttendanceRecordController,
    updateAttendanceClockWindowsController,
    bulkAttendanceClockWindowsController,
    bulkDeleteAttendanceController,
    generateAttendanceController,
    attendanceReportController,
    listAttendanceEmployeeOptionsController,
} from "./attendance.controller.js";
import {
    checkInSchema,
    checkOutSchema,
    breakStartSchema,
    breakEndSchema,
    correctionSchema,
    approvalSchema,
    bulkAttendanceApprovalSchema,
    bulkAttendanceClearSchema,
    createAttendanceRecordSchema,
    updateAttendanceClockWindowsSchema,
    bulkAttendanceClockWindowsSchema,
    bulkAttendanceDeleteSchema,
} from "./attendance.validation.js";
import authMiddleware from "../../middleware/auth.middleware.js";
import { requireSuperAdmin } from "../../middleware/super-admin.middleware.js";
import { getBulkAttendanceContext, saveBulkAttendance } from "./attendance.bulk.controller.js";
import permissionMiddleware from "../../middleware/permission.middleware.js";
import { validate } from "../../common/validators/zod.js";

const router = Router();
router.use(authMiddleware);

// Platform-only monthly attendance workspace and destructive batch delete.
router.get("/bulk-monthly/context", requireSuperAdmin, getBulkAttendanceContext);
router.post("/bulk-monthly", requireSuperAdmin, saveBulkAttendance);
router.post("/batch/delete", requireSuperAdmin, validate(bulkAttendanceDeleteSchema), bulkDeleteAttendanceController);

// Employee self-service clocking.
router.post("/check-in", validate(checkInSchema), permissionMiddleware("attendance", "attendance", "CREATE"), checkInController);
router.post("/check-out", validate(checkOutSchema), permissionMiddleware("attendance", "attendance", "UPDATE"), checkOutController);

// Individual and bulk attendance record creation / clock-window management.
router.post("/records", validate(createAttendanceRecordSchema), permissionMiddleware("attendance", "attendance", "CREATE"), createAttendanceRecordController);
router.post("/batch/approval", validate(bulkAttendanceApprovalSchema), permissionMiddleware("attendance", "attendance", "APPROVE"), bulkAttendanceApprovalController);
router.post("/batch/clear", validate(bulkAttendanceClearSchema), permissionMiddleware("attendance", "attendance", "UPDATE"), bulkClearAttendanceController);
router.post("/batch/windows", validate(bulkAttendanceClockWindowsSchema), permissionMiddleware("attendance", "attendance", "UPDATE"), bulkAttendanceClockWindowsController);

// Attendance records.
router.get("/employee-options", permissionMiddleware("attendance", "attendance", "READ"), listAttendanceEmployeeOptionsController);
router.get("/", permissionMiddleware("attendance", "attendance", "READ"), listAttendanceController);
router.get("/report", permissionMiddleware("attendance", "attendance", "READ"), attendanceReportController);
router.get("/events", permissionMiddleware("attendance", "attendance", "READ"), listAttendanceEventsController);
router.get("/employee/:employeeId", permissionMiddleware("attendance", "attendance", "READ"), getEmployeeAttendanceController);
router.get("/:id", permissionMiddleware("attendance", "attendance", "READ"), getAttendanceController);

// Calendar generation.
router.post("/employee/:employeeId/generate", permissionMiddleware("attendance", "attendance", "MANAGE"), generateAttendanceController);

// Break management.
router.post("/:id/break/start", validate(breakStartSchema), permissionMiddleware("attendance", "attendance", "UPDATE"), startBreakController);
router.post("/:id/break/end", validate(breakEndSchema), permissionMiddleware("attendance", "attendance", "UPDATE"), endBreakController);

// HR/admin correction and individual clock windows.
router.patch("/:id/windows", validate(updateAttendanceClockWindowsSchema), permissionMiddleware("attendance", "attendance", "UPDATE"), updateAttendanceClockWindowsController);
router.patch("/:id/correct", validate(correctionSchema), permissionMiddleware("attendance", "attendance", "UPDATE"), correctAttendanceController);
router.patch("/:id/approval", validate(approvalSchema), permissionMiddleware("attendance", "attendance", "APPROVE"), approveAttendanceController);

export default router;
