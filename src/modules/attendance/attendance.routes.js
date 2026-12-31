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
} from "./attendance.validation.js";

import authMiddleware from "../../middleware/auth.middleware.js";
import { requireSuperAdmin } from "../../middleware/super-admin.middleware.js";
import { getBulkAttendanceContext, saveBulkAttendance } from "./attendance.bulk.controller.js";
import permissionMiddleware from "../../middleware/permission.middleware.js";

import { validate } from "../../common/validators/zod.js";

const router = Router();

router.use(authMiddleware);

// Platform-only monthly attendance test workflow. This is deliberately not
// permission-grantable to company roles.
router.get("/bulk-monthly/context", requireSuperAdmin, getBulkAttendanceContext);
router.post("/bulk-monthly", requireSuperAdmin, saveBulkAttendance);

/*
|--------------------------------------------------------------------------
| Employee self-service
|--------------------------------------------------------------------------
*/

router.post(
    "/check-in",
    validate(checkInSchema),
    permissionMiddleware(
        "attendance",
        "attendance",
        "CREATE",
    ),
    checkInController,
);

router.post(
    "/check-out",
    validate(checkOutSchema),
    permissionMiddleware(
        "attendance",
        "attendance",
        "UPDATE",
    ),
    checkOutController,
);

/*
|--------------------------------------------------------------------------
| Attendance records
|--------------------------------------------------------------------------
*/

router.get(
    "/employee-options",
    permissionMiddleware("attendance", "attendance", "READ"),
    listAttendanceEmployeeOptionsController,
);

router.get(
    "/",
    permissionMiddleware(
        "attendance",
        "attendance",
        "READ",
    ),
    listAttendanceController,
);

router.get(
    "/report",
    permissionMiddleware(
        "attendance",
        "attendance",
        "READ",
    ),
    attendanceReportController,
);

router.get(
    "/events",
    permissionMiddleware("attendance", "attendance", "READ"),
    listAttendanceEventsController,
);

router.get(
    "/:id",
    permissionMiddleware(
        "attendance",
        "attendance",
        "READ",
    ),
    getAttendanceController,
);

/*
|--------------------------------------------------------------------------
| Employee history
|--------------------------------------------------------------------------
*/

router.get(
    "/employee/:employeeId",
    permissionMiddleware(
        "attendance",
        "attendance",
        "READ",
    ),
    getEmployeeAttendanceController,
);

/*
|--------------------------------------------------------------------------
| Attendance calendar generation
|--------------------------------------------------------------------------
*/

router.post(
    "/employee/:employeeId/generate",
    permissionMiddleware(
        "attendance",
        "attendance",
        "MANAGE",
    ),
    generateAttendanceController,
);

/*
|--------------------------------------------------------------------------
| Break management
|--------------------------------------------------------------------------
*/

router.post(
    "/:id/break/start",
    validate(breakStartSchema),
    permissionMiddleware(
        "attendance",
        "attendance",
        "UPDATE",
    ),
    startBreakController,
);

router.post(
    "/:id/break/end",
    validate(breakEndSchema),
    permissionMiddleware(
        "attendance",
        "attendance",
        "UPDATE",
    ),
    endBreakController,
);

/*
|--------------------------------------------------------------------------
| HR/Admin correction
|--------------------------------------------------------------------------
*/

router.patch(
    "/:id/correct",
    validate(correctionSchema),
    permissionMiddleware(
        "attendance",
        "attendance",
        "UPDATE",
    ),
    correctAttendanceController,
);

/*
|--------------------------------------------------------------------------
| Attendance approval / locking
|--------------------------------------------------------------------------
*/

router.patch(
    "/:id/approval",
    validate(approvalSchema),
    permissionMiddleware(
        "attendance",
        "attendance",
        "APPROVE",
    ),
    approveAttendanceController,
);

// Batch operations are capped at 100 records per request and remain tenant-scoped.
router.post(
    "/batch/approval",
    validate(bulkAttendanceApprovalSchema),
    permissionMiddleware("attendance", "attendance", "APPROVE"),
    bulkAttendanceApprovalController,
);

router.post(
    "/batch/clear",
    validate(bulkAttendanceClearSchema),
    permissionMiddleware("attendance", "attendance", "UPDATE"),
    bulkClearAttendanceController,
);

export default router;
