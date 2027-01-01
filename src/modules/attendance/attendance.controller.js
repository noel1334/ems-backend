// src/modules/attendance/attendance.controller.js

import asyncHandler from "../../common/utils/asyncHandler.js";

import {
    checkIn,
    checkOut,
    startBreak,
    endBreak,
    getAttendance,
    getEmployeeAttendance,
    listAttendance,
    listAttendanceEvents,
    correctAttendance,
    approveAttendance,
    bulkUpdateAttendanceApproval,
    bulkClearAttendance,
    createAttendanceRecord,
    updateAttendanceClockWindows,
    bulkUpdateAttendanceClockWindows,
    bulkDeleteAttendance,
    generateEmployeeAttendance,
    getAttendanceReport,
    listAttendanceEmployeeOptions,
} from "./attendance.service.js";
import { attendanceEventQuerySchema } from "./attendance.validation.js";
import AppError from "../../common/errors/AppError.js";

export const checkInController =
    asyncHandler(async (req, res) => {
        const employeeId =
            req.body.employeeId ??
            req.user.employeeId;

        const isSuperAdmin = req.permission?.grantedBy === "SUPER_ADMIN";
        const companyId = isSuperAdmin ? req.body.companyId : req.user.companyId;
        if (!companyId) throw new AppError("Select a company before recording attendance", 400, "COMPANY_REQUIRED");

        const attendance = await checkIn({
            companyId,
            employeeId,

            occurredAt:
                req.body.occurredAt
                    ? new Date(
                        req.body.occurredAt,
                    )
                    : new Date(),

            source: req.body.source,
            deviceId: req.body.deviceId,

            latitude:
                req.body.latitude,

            longitude:
                req.body.longitude,

            notes: req.body.notes,

            ipAddress:
                req.ip,

            userAgent:
                req.get("user-agent"),
        });

        return res.status(200).json({
            success: true,
            message: "Attendance check-in successful",
            data: attendance,
        });
    });

export const checkOutController =
    asyncHandler(async (req, res) => {
        const employeeId =
            req.body.employeeId ??
            req.user.employeeId;

        const isSuperAdmin = req.permission?.grantedBy === "SUPER_ADMIN";
        const companyId = isSuperAdmin ? req.body.companyId : req.user.companyId;
        if (!companyId) throw new AppError("Select a company before recording attendance", 400, "COMPANY_REQUIRED");

        const attendance =
            await checkOut({
                companyId,
                employeeId,

                occurredAt:
                    req.body.occurredAt
                        ? new Date(
                            req.body.occurredAt,
                        )
                        : new Date(),

                source: req.body.source,
                deviceId: req.body.deviceId,

                latitude:
                    req.body.latitude,

                longitude:
                    req.body.longitude,

                notes: req.body.notes,

                ipAddress:
                    req.ip,

                userAgent:
                    req.get("user-agent"),
            });

        return res.status(200).json({
            success: true,
            message: "Attendance check-out successful",
            data: attendance,
        });
    });

export const startBreakController =
    asyncHandler(async (req, res) => {
        const isSuperAdmin = req.permission?.grantedBy === "SUPER_ADMIN";
        const companyId = isSuperAdmin ? req.body.companyId : req.user.companyId;
        if (!companyId) throw new AppError("Select a company before managing attendance breaks", 400, "COMPANY_REQUIRED");
        const result =
            await startBreak({
                companyId,

                attendanceId:
                    req.params.id,

                breakName:
                    req.body.breakName,

                occurredAt:
                    req.body.occurredAt
                        ? new Date(
                            req.body.occurredAt,
                        )
                        : new Date(),

                source:
                    req.body.source,
            });

        return res.status(200).json({
            success: true,
            message: "Break started",
            data: result,
        });
    });

export const endBreakController =
    asyncHandler(async (req, res) => {
        const isSuperAdmin = req.permission?.grantedBy === "SUPER_ADMIN";
        const companyId = isSuperAdmin ? req.body.companyId : req.user.companyId;
        if (!companyId) throw new AppError("Select a company before managing attendance breaks", 400, "COMPANY_REQUIRED");
        const result =
            await endBreak({
                companyId,

                attendanceId:
                    req.params.id,

                occurredAt:
                    req.body.occurredAt
                        ? new Date(
                            req.body.occurredAt,
                        )
                        : new Date(),

                source:
                    req.body.source,
            });

        return res.status(200).json({
            success: true,
            message: "Break ended",
            data: result,
        });
    });

export const listAttendanceEventsController =
    asyncHandler(async (req, res) => {
        // Validate query values without assigning to req.query (a getter in Express 5).
        const parsed = attendanceEventQuerySchema.safeParse(req.query);
        if (!parsed.success) {
            throw new AppError("Invalid attendance event filters", 400, {
                code: "VALIDATION_ERROR",
                details: parsed.error.flatten(),
            });
        }

        const result = await listAttendanceEvents({
            // Platform Super Admin has no tenant companyId. The permission
            // middleware has already verified the SYSTEM SUPER_ADMIN role.
            companyId: req.permission?.grantedBy === "SUPER_ADMIN" ? undefined : req.user.companyId,
            ...parsed.data,
        });

        return res.status(200).json({ success: true, data: result });
    });

export const getAttendanceController =
    asyncHandler(async (req, res) => {
        const result =
            await getAttendance({
                companyId:
                    req.user.companyId,

                id: req.params.id,
            });

        return res.status(200).json({
            success: true,
            data: attendance,
        });
    });

export const listAttendanceController =
    asyncHandler(async (req, res) => {
        const isSuperAdmin = req.permission?.grantedBy === "SUPER_ADMIN";
        const companyId = isSuperAdmin
            ? String(req.query.companyId ?? "").trim()
            : req.user.companyId;

        if (isSuperAdmin && !companyId) {
            throw new AppError("Select a company before viewing attendance", 400, "COMPANY_REQUIRED");
        }

        const result = await listAttendance({
            ...req.query,
            companyId,
            page: Number(req.query.page ?? 1),
            limit: Number(req.query.limit ?? 20),
            from: req.query.from ? new Date(req.query.from) : undefined,
            to: req.query.to ? new Date(req.query.to) : undefined,
        });

        return res.status(200).json({ success: true, data: result });
    });

export const getEmployeeAttendanceController =
    asyncHandler(async (req, res) => {
        const from = req.query.from
            ? new Date(req.query.from)
            : new Date();

        const to = req.query.to
            ? new Date(req.query.to)
            : new Date();

        const result =
            await getEmployeeAttendance({
                companyId:
                    req.user.companyId,

                employeeId:
                    req.params.employeeId,

                from,
                to,
            });

        return res.status(200).json({
            success: true,
            data: result,
        });
    });

export const correctAttendanceController =
    asyncHandler(async (req, res) => {
        const result =
            await correctAttendance({
                companyId: req.permission?.grantedBy === "SUPER_ADMIN" ? undefined : req.user.companyId,

                id: req.params.id,

                data: req.body,

                userId:
                    req.user.userId,
            });

        return res.status(200).json({
            success: true,
            message:
                "Attendance corrected successfully",
            data: result,
        });
    });

export const approveAttendanceController =
    asyncHandler(async (req, res) => {
        const result =
            await approveAttendance({
                companyId: req.permission?.grantedBy === "SUPER_ADMIN" ? undefined : req.user.companyId,

                id: req.params.id,

                approved:
                    req.body.approved,

                notes:
                    req.body.notes,
            });

        return res.status(200).json({
            success: true,
            message: req.body.approved
                ? "Attendance approved and locked"
                : "Attendance rejected",

            data: result,
        });
    });

export const generateAttendanceController =
    asyncHandler(async (req, res) => {
        const result =
            await generateEmployeeAttendance({
                companyId:
                    req.user.companyId,

                employeeId:
                    req.params.employeeId,

                from: new Date(
                    req.query.from,
                ),

                to: new Date(
                    req.query.to,
                ),
            });

        return res.status(200).json({
            success: true,
            message:
                "Attendance calendar generated",
            data: result,
        });
    });

export const attendanceReportController =
    asyncHandler(async (req, res) => {
        const result =
            await getAttendanceReport({
                companyId:
                    req.user.companyId,

                from: new Date(
                    req.query.from,
                ),

                to: new Date(
                    req.query.to,
                ),

                employeeId:
                    req.query.employeeId,

                departmentId:
                    req.query.departmentId,

                status:
                    req.query.status,
            });

        return res.status(200).json({
            success: true,
            data: result,
        });
    });

export const listAttendanceEmployeeOptionsController = asyncHandler(async (req, res) => {
    const isSuperAdmin = req.permission?.grantedBy === "SUPER_ADMIN";
    const companyId = isSuperAdmin
        ? String(req.query.companyId ?? "").trim()
        : req.user.companyId;

    if (isSuperAdmin && !companyId) {
        throw new AppError("Select a company before loading attendance employees", 400, "COMPANY_REQUIRED");
    }

    const data = await listAttendanceEmployeeOptions({
        companyId,
        page: req.query.page,
        limit: req.query.limit,
    });
    return res.json({ success: true, data });
});

export const bulkAttendanceApprovalController = asyncHandler(async (req, res) => {
    const result = await bulkUpdateAttendanceApproval({
        companyId: req.permission?.grantedBy === "SUPER_ADMIN" ? undefined : req.user.companyId,
        ids: req.body.ids,
        approved: req.body.approved,
        notes: req.body.notes,
    });
    return res.status(200).json({ success: true, data: result });
});

export const bulkClearAttendanceController = asyncHandler(async (req, res) => {
    const result = await bulkClearAttendance({
        companyId: req.permission?.grantedBy === "SUPER_ADMIN" ? undefined : req.user.companyId,
        ids: req.body.ids,
        reason: req.body.reason,
        userId: req.user.userId,
    });
    return res.status(200).json({ success: true, data: result });
});

export const createAttendanceRecordController = asyncHandler(async (req, res) => {
    const companyId = req.permission?.grantedBy === "SUPER_ADMIN" ? req.body.companyId : req.user.companyId;
    if (!companyId) throw new AppError("Select a company for this attendance record", 400, "COMPANY_REQUIRED");
    const result = await createAttendanceRecord({ companyId, employeeId: req.body.employeeId, attendanceDate: req.body.attendanceDate, status: req.body.status, windows: req.body.windows, actorUserId: req.user.userId });
    return res.status(201).json({ success: true, message: "Attendance record created", data: result });
});

export const updateAttendanceClockWindowsController = asyncHandler(async (req, res) => {
    const result = await updateAttendanceClockWindows({ companyId: req.permission?.grantedBy === "SUPER_ADMIN" ? undefined : req.user.companyId, id: req.params.id, windows: req.body.windows, actorUserId: req.user.userId });
    return res.json({ success: true, message: "Attendance clocking windows updated", data: result });
});

export const bulkAttendanceClockWindowsController = asyncHandler(async (req, res) => {
    const result = await bulkUpdateAttendanceClockWindows({ companyId: req.permission?.grantedBy === "SUPER_ADMIN" ? undefined : req.user.companyId, items: req.body.items, actorUserId: req.user.userId });
    return res.json({ success: true, message: "Attendance clocking windows updated", data: result });
});

export const bulkDeleteAttendanceController = asyncHandler(async (req, res) => {
    const result = await bulkDeleteAttendance({ ids: req.body.ids, reason: req.body.reason, actorUserId: req.user.userId, ipAddress: req.ip, userAgent: req.get("user-agent") });
    return res.json({ success: true, message: "Selected attendance records deleted", data: result });
});
