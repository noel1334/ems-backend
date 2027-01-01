// src/modules/attendance/attendance.service.js

import {
    addDays,
    differenceInMinutes,
    endOfDay,
    format,
    isAfter,
    isBefore,
    isEqual,
    startOfDay,
} from "date-fns";

import prisma from "../../config/database.js";
import AppError from "../../common/errors/AppError.js";
import { writeAudit } from "../../common/utils/audit.js";

import {
    findEmployeeById,
    findAttendanceByEmployeeAndDate,
    findAttendanceById,
    createAttendance,
    updateAttendance,
    createAttendanceEvent,
    createAttendanceBreak,
    updateAttendanceBreak,
    findOpenBreak,
    listAttendances,
    findAttendanceForEmployeeRange,
    findAttendanceRange,
    listAttendanceEvents as listAttendanceEventsRepository,
} from "./attendance.repository.js";

export const normalizeAttendanceClockWindows = (input = {}, attendanceDate) => {
    const date = new Date(attendanceDate);
    if (Number.isNaN(date.getTime())) throw new AppError("A valid attendance date is required", 400, "INVALID_ATTENDANCE_DATE");
    const result = {};
    for (const [startKey, endKey] of [["checkInWindowStartAt", "checkInWindowEndAt"], ["checkOutWindowStartAt", "checkOutWindowEndAt"]]) {
        const startRaw = input[startKey] ?? null;
        const endRaw = input[endKey] ?? null;
        if ((startRaw && !endRaw) || (!startRaw && endRaw)) throw new AppError("Set both the start and end of each clocking window, or leave both empty", 400, "INCOMPLETE_CLOCK_WINDOW");
        const start = startRaw ? new Date(startRaw) : null;
        const end = endRaw ? new Date(endRaw) : null;
        if ((start && Number.isNaN(start.getTime())) || (end && Number.isNaN(end.getTime()))) throw new AppError("Clocking window contains an invalid date/time", 400, "INVALID_CLOCK_WINDOW");
        if (start && end) {
            if (end <= start) throw new AppError("Clocking window end must be later than its start", 400, "INVALID_CLOCK_WINDOW_RANGE");
        }
        result[startKey] = start;
        result[endKey] = end;
    }
    return result;
};

const assertWithinClockWindow = (attendance, kind, occurredAt) => {
    const start = attendance?.[`${kind}WindowStartAt`];
    const end = attendance?.[`${kind}WindowEndAt`];
    if (!start && !end) return;
    if (!start || !end) throw new AppError(`The ${kind === "checkIn" ? "clock-in" : "clock-out"} window is not configured correctly`, 409, "CLOCK_WINDOW_MISCONFIGURED");
    if (occurredAt < start || occurredAt > end) {
        const label = kind === "checkIn" ? "Clock-in" : "Clock-out";
        throw new AppError(`${label} is outside the allowed time window configured for this attendance record`, 403, "OUTSIDE_CLOCK_WINDOW");
    }
};

const DEFAULT_GRACE_MINUTES = 0;

const DAY_MAP = {
    SUNDAY: "SUNDAY",
    MONDAY: "MONDAY",
    TUESDAY: "TUESDAY",
    WEDNESDAY: "WEDNESDAY",
    THURSDAY: "THURSDAY",
    FRIDAY: "FRIDAY",
    SATURDAY: "SATURDAY",
};

const getDayName = (date) =>
    format(date, "EEEE").toUpperCase();

const parseTime = (date, time) => {
    if (!time) {
        return null;
    }

    const [hours, minutes] = String(time)
        .split(":")
        .map(Number);

    if (
        Number.isNaN(hours) ||
        Number.isNaN(minutes) ||
        hours < 0 ||
        hours > 23 ||
        minutes < 0 ||
        minutes > 59
    ) {
        throw new AppError(
            `Invalid shift time: ${time}`,
            500,
        );
    }

    const result = new Date(date);

    result.setHours(hours, minutes, 0, 0);

    return result;
};

const getEffectiveScheduleAssignment = async (
    employeeId,
    attendanceDate,
    tx = prisma,
) => {
    return tx.employeeScheduleAssignment.findFirst({
        where: {
            employeeId,
            isActive: true,

            effectiveFrom: {
                lte: endOfDay(attendanceDate),
            },

            OR: [
                {
                    effectiveTo: null,
                },
                {
                    effectiveTo: {
                        gte: startOfDay(attendanceDate),
                    },
                },
            ],
        },

        include: {
            schedule: {
                include: {
                    days: true,
                },
            },
        },

        orderBy: {
            effectiveFrom: "desc",
        },
    });
};

const findScheduleDay = (
    assignment,
    attendanceDate,
) => {
    if (!assignment?.schedule?.days) {
        return null;
    }

    const dayName = getDayName(attendanceDate);

    return (
        assignment.schedule.days.find(
            (day) => String(day.dayOfWeek).toUpperCase() === dayName,
        ) ?? null
    );
};

const isHoliday = async (
    companyId,
    attendanceDate,
    tx = prisma,
) => {
    const exactHoliday = await tx.holiday.findFirst({
        where: {
            companyId,
            isActive: true,
            date: {
                gte: startOfDay(attendanceDate),
                lte: endOfDay(attendanceDate),
            },
        },
    });

    if (exactHoliday) {
        return exactHoliday;
    }

    const recurringHolidays = await tx.holiday.findMany({
        where: {
            companyId,
            isActive: true,
            isRecurring: true,
        },
    });

    const month = attendanceDate.getMonth() + 1;
    const day = attendanceDate.getDate();

    return (
        recurringHolidays.find((holiday) => {
            const holidayDate = new Date(holiday.date);

            return (
                holidayDate.getMonth() + 1 === month &&
                holidayDate.getDate() === day
            );
        }) ?? null
    );
};

const buildShiftWindow = (
    attendanceDate,
    scheduleDay,
) => {
    if (!scheduleDay?.shift) {
        return null;
    }

    const shift = scheduleDay.shift;

    const startTime =
        scheduleDay.startTime ?? shift.startTime;

    const endTime =
        scheduleDay.endTime ?? shift.endTime;

    if (!startTime || !endTime) {
        return null;
    }

    const scheduledStartAt = parseTime(
        attendanceDate,
        startTime,
    );

    let scheduledEndAt = parseTime(
        attendanceDate,
        endTime,
    );

    if (
        shift.isOvernight ||
        scheduledEndAt <= scheduledStartAt
    ) {
        scheduledEndAt = addDays(
            scheduledEndAt,
            1,
        );
    }

    return {
        shift,
        scheduledStartAt,
        scheduledEndAt,
    };
};

const calculateLateMinutes = (
    checkInAt,
    scheduledStartAt,
    graceMinutes = DEFAULT_GRACE_MINUTES,
) => {
    if (!checkInAt || !scheduledStartAt) {
        return 0;
    }

    const effectiveStart = new Date(
        scheduledStartAt,
    );

    effectiveStart.setMinutes(
        effectiveStart.getMinutes() + graceMinutes,
    );

    if (
        isBefore(checkInAt, effectiveStart) ||
        isEqual(checkInAt, effectiveStart)
    ) {
        return 0;
    }

    return Math.max(
        0,
        differenceInMinutes(
            checkInAt,
            effectiveStart,
        ),
    );
};

const calculateEarlyDepartureMinutes = (
    checkOutAt,
    scheduledEndAt,
    allowedEarlyMinutes = 0,
) => {
    if (!checkOutAt || !scheduledEndAt) {
        return 0;
    }

    const earliestAllowedEnd = new Date(
        scheduledEndAt,
    );

    earliestAllowedEnd.setMinutes(
        earliestAllowedEnd.getMinutes() -
        allowedEarlyMinutes,
    );

    if (
        isAfter(checkOutAt, earliestAllowedEnd) ||
        isEqual(checkOutAt, earliestAllowedEnd)
    ) {
        return 0;
    }

    return Math.max(
        0,
        differenceInMinutes(
            earliestAllowedEnd,
            checkOutAt,
        ),
    );
};

const calculateBreakMinutes = (breaks = []) =>
    breaks.reduce((total, item) => {
        if (!item.breakEndAt) {
            return total;
        }

        return (
            total +
            Math.max(
                0,
                differenceInMinutes(
                    new Date(item.breakEndAt),
                    new Date(item.breakStartAt),
                ),
            )
        );
    }, 0);

const calculateWorkedMinutes = (
    checkInAt,
    checkOutAt,
    breakMinutes,
) => {
    if (!checkInAt || !checkOutAt) {
        return 0;
    }

    const grossMinutes = differenceInMinutes(
        new Date(checkOutAt),
        new Date(checkInAt),
    );

    return Math.max(
        0,
        grossMinutes - breakMinutes,
    );
};

const determineStatus = ({
    checkInAt,
    checkOutAt,
    lateMinutes,
    workedMinutes,
    scheduledMinutes,
}) => {
    if (!checkInAt) {
        return "ABSENT";
    }

    if (!checkOutAt) {
        return "INCOMPLETE";
    }

    if (
        scheduledMinutes &&
        workedMinutes < Math.floor(scheduledMinutes / 2)
    ) {
        return "HALF_DAY";
    }

    if (lateMinutes > 0) {
        return "LATE";
    }

    return "PRESENT";
};

const getAttendanceContext = async (
    companyId,
    employeeId,
    attendanceDate,
    tx = prisma,
) => {
    const employee = await findEmployeeById(
        employeeId,
        companyId,
        tx,
    );

    if (!employee) {
        throw new AppError(
            "Employee not found",
            404,
        );
    }

    const holiday = await isHoliday(
        companyId,
        attendanceDate,
        tx,
    );

    if (holiday) {
        return {
            employee,
            holiday,
            assignment: null,
            scheduleDay: null,
            shiftWindow: null,
        };
    }

    const assignment =
        await getEffectiveScheduleAssignment(
            employeeId,
            attendanceDate,
            tx,
        );

    if (!assignment) {
        return {
            employee,
            holiday: null,
            assignment: null,
            scheduleDay: null,
            shiftWindow: null,
        };
    }

    const scheduleDay = findScheduleDay(
        assignment,
        attendanceDate,
    );

    if (!scheduleDay) {
        return {
            employee,
            holiday: null,
            assignment,
            scheduleDay: null,
            shiftWindow: null,
        };
    }

    const shiftWindow = buildShiftWindow(
        attendanceDate,
        scheduleDay,
    );

    return {
        employee,
        holiday: null,
        assignment,
        scheduleDay,
        shiftWindow,
    };
};

const resolveAttendanceDate = (
    occurredAt,
    scheduledStartAt,
) => {
    if (!scheduledStartAt) {
        return startOfDay(occurredAt);
    }

    /*
       * For overnight shifts, a checkout may occur
          * after midnight. The attendance record remains
             * attached to the shift's original work date.
                */
    const difference = differenceInMinutes(
        occurredAt,
        scheduledStartAt,
    );

    if (difference >= 0) {
        return startOfDay(scheduledStartAt);
    }

    return startOfDay(occurredAt);
};

const recalculateAttendance = async (
    attendanceId,
    tx = prisma,
) => {
    const attendance =
        await tx.attendance.findUnique({
            where: {
                id: attendanceId,
            },
            include: {
                breaks: true,
            },
        });

    if (!attendance) {
        throw new AppError(
            "Attendance record not found",
            404,
        );
    }

    const breakMinutes =
        calculateBreakMinutes(
            attendance.breaks,
        );

    const workedMinutes =
        calculateWorkedMinutes(
            attendance.checkInAt,
            attendance.checkOutAt,
            breakMinutes,
        );

    const lateMinutes =
        attendance.scheduledStartAt
            ? calculateLateMinutes(
                attendance.checkInAt,
                attendance.scheduledStartAt,
                0,
            )
            : 0;

    const earlyDepartureMinutes =
        attendance.scheduledEndAt
            ? calculateEarlyDepartureMinutes(
                attendance.checkOutAt,
                attendance.scheduledEndAt,
                0,
            )
            : 0;

    const overtimeMinutes =
        attendance.scheduledEndAt && attendance.checkOutAt
            ? Math.max(
                0,
                differenceInMinutes(
                    new Date(attendance.checkOutAt),
                    new Date(attendance.scheduledEndAt),
                ),
            )
            : 0;

    const status = determineStatus({
        checkInAt: attendance.checkInAt,
        checkOutAt: attendance.checkOutAt,
        lateMinutes,
        workedMinutes,
        scheduledMinutes:
            attendance.scheduledMinutes,
    });

    return tx.attendance.update({
        where: {
            id: attendanceId,
        },

        data: {
            breakMinutes,
            workedMinutes,
            lateMinutes,
            earlyDepartureMinutes,
            overtimeMinutes,
            status:
                attendance.status === "CORRECTED"
                    ? "CORRECTED"
                    : status,
        },

        include: {
            events: {
                orderBy: {
                    occurredAt: "asc",
                },
            },
            breaks: {
                orderBy: {
                    breakStartAt: "asc",
                },
            },
        },
    });
};

export const checkIn = async ({
    companyId,
    employeeId,
    occurredAt = new Date(),
    source = "WEB",
    deviceId,
    latitude,
    longitude,
    notes,
    ipAddress,
    userAgent,
}) => {
    return prisma.$transaction(async (tx) => {
        const context =
            await getAttendanceContext(
                companyId,
                employeeId,
                occurredAt,
                tx,
            );

        const {
            holiday,
            scheduleDay,
            shiftWindow,
        } = context;

        let attendanceDate;

        if (shiftWindow) {
            attendanceDate = startOfDay(
                shiftWindow.scheduledStartAt,
            );
        } else {
            attendanceDate = startOfDay(
                occurredAt,
            );
        }

        let attendance =
            await findAttendanceByEmployeeAndDate(
                employeeId,
                attendanceDate,
                tx,
            );

        if (attendance?.isLocked) {
            throw new AppError(
                "Attendance record is locked",
                409,
            );
        }

        if (attendance?.checkInAt) {
            throw new AppError(
                "Employee has already checked in for this attendance date",
                409,
            );
        }

        assertWithinClockWindow(attendance, "checkIn", occurredAt);

        const scheduledStartAt =
            shiftWindow?.scheduledStartAt ?? null;

        const scheduledEndAt =
            shiftWindow?.scheduledEndAt ?? null;

        const scheduledMinutes =
            scheduledStartAt && scheduledEndAt
                ? Math.max(
                    0,
                    differenceInMinutes(
                        scheduledEndAt,
                        scheduledStartAt,
                    ),
                )
                : null;

        if (!attendance) {
            attendance = await createAttendance(
                {
                    companyId,
                    employeeId,
                    attendanceDate,

                    shiftId:
                        shiftWindow?.shift?.id ?? null,

                    scheduleId:
                        context.assignment?.scheduleId ??
                        null,

                    scheduledStartAt,
                    scheduledEndAt,
                    scheduledMinutes,

                    checkInAt: occurredAt,

                    status: holiday
                        ? "HOLIDAY"
                        : scheduleDay &&
                            scheduleDay.isWorkingDay === false
                            ? "REST_DAY"
                            : "INCOMPLETE",
                },
                tx,
            );
        } else {
            attendance =
                await updateAttendance(
                    attendance.id,
                    {
                        checkInAt: occurredAt,
                        scheduledStartAt,
                        scheduledEndAt,
                        scheduledMinutes,
                        shiftId:
                            shiftWindow?.shift?.id ??
                            attendance.shiftId,
                        scheduleId:
                            context.assignment?.scheduleId ??
                            attendance.scheduleId,
                    },
                    tx,
                );
        }

        await createAttendanceEvent(
            {
                attendanceId: attendance.id,
                type: "CHECK_IN",
                occurredAt,
                source,
                deviceId,
                latitude,
                longitude,
                ipAddress,
                userAgent,
                notes,
            },
            tx,
        );

        return recalculateAttendance(
            attendance.id,
            tx,
        );
    });
};

export const checkOut = async ({
    companyId,
    employeeId,
    occurredAt = new Date(),
    source = "WEB",
    deviceId,
    latitude,
    longitude,
    notes,
    ipAddress,
    userAgent,
}) => {
    return prisma.$transaction(async (tx) => {
        const today = startOfDay(occurredAt);
        const yesterday = startOfDay(addDays(occurredAt, -1));

        // Prefer an actually open shift, not merely today's date row. A generated
        // REST_DAY/ABSENT row for today must not hide an overnight shift started yesterday.
        const [todayRecord, yesterdayRecord] = await Promise.all([
            findAttendanceByEmployeeAndDate(employeeId, today, tx),
            findAttendanceByEmployeeAndDate(employeeId, yesterday, tx),
        ]);
        const candidates = [todayRecord, yesterdayRecord].filter(Boolean);
        let attendance = candidates.find((record) => record.checkInAt && !record.checkOutAt) ?? null;

        if (!attendance) {
            if (candidates.some((record) => record.checkInAt && record.checkOutAt)) {
                throw new AppError("Employee has already checked out", 409);
            }
            if (candidates.length) {
                throw new AppError("Employee has not checked in", 409);
            }
            throw new AppError("No active attendance record found for checkout", 404);
        }

        if (attendance.isLocked) {
            throw new AppError(
                "Attendance record is locked",
                409,
            );
        }

        assertWithinClockWindow(attendance, "checkOut", occurredAt);

        if (!attendance.checkInAt) {
            throw new AppError(
                "Employee has not checked in",
                409,
            );
        }

        if (attendance.checkOutAt) {
            throw new AppError(
                "Employee has already checked out",
                409,
            );
        }

        if (
            isBefore(
                occurredAt,
                new Date(attendance.checkInAt),
            )
        ) {
            throw new AppError(
                "Checkout time cannot be before check-in time",
                400,
            );
        }

        const openBreak = await findOpenBreak(attendance.id, tx);
        if (openBreak) {
            throw new AppError("End the active break before checking out", 409);
        }

        await updateAttendance(
            attendance.id,
            {
                checkOutAt: occurredAt,
            },
            tx,
        );

        await createAttendanceEvent(
            {
                attendanceId: attendance.id,
                type: "CHECK_OUT",
                occurredAt,
                source,
                deviceId,
                latitude,
                longitude,
                ipAddress,
                userAgent,
                notes,
            },
            tx,
        );

        return recalculateAttendance(
            attendance.id,
            tx,
        );
    });
};

export const startBreak = async ({
    companyId,
    attendanceId,
    breakName,
    occurredAt = new Date(),
    source = "WEB",
}) => {
    return prisma.$transaction(async (tx) => {
        const attendance =
            await findAttendanceById(
                attendanceId,
                companyId,
                tx,
            );

        if (!attendance) {
            throw new AppError(
                "Attendance record not found",
                404,
            );
        }

        if (attendance.isLocked) {
            throw new AppError(
                "Attendance record is locked",
                409,
            );
        }

        if (!attendance.checkInAt) {
            throw new AppError(
                "Employee must check in before starting a break",
                409,
            );
        }

        if (attendance.checkOutAt) {
            throw new AppError(
                "Cannot start a break after checkout",
                409,
            );
        }

        const openBreak =
            await findOpenBreak(
                attendance.id,
                tx,
            );

        if (openBreak) {
            throw new AppError(
                "Employee already has an active break",
                409,
            );
        }

        const breakRecord =
            await createAttendanceBreak(
                {
                    attendanceId: attendance.id,
                    breakName,
                    breakStartAt: occurredAt,
                },
                tx,
            );

        await createAttendanceEvent(
            {
                attendanceId: attendance.id,
                type: "BREAK_START",
                occurredAt,
                source,
            },
            tx,
        );

        return breakRecord;
    });
};

export const endBreak = async ({
    companyId,
    attendanceId,
    occurredAt = new Date(),
    source = "WEB",
}) => {
    return prisma.$transaction(async (tx) => {
        const attendance =
            await findAttendanceById(
                attendanceId,
                companyId,
                tx,
            );

        if (!attendance) {
            throw new AppError(
                "Attendance record not found",
                404,
            );
        }

        if (attendance.isLocked) {
            throw new AppError(
                "Attendance record is locked",
                409,
            );
        }

        const openBreak =
            await findOpenBreak(
                attendance.id,
                tx,
            );

        if (!openBreak) {
            throw new AppError(
                "No active break found",
                409,
            );
        }

        if (
            isBefore(
                occurredAt,
                new Date(openBreak.breakStartAt),
            )
        ) {
            throw new AppError(
                "Break end cannot be before break start",
                400,
            );
        }

        const durationMinutes =
            differenceInMinutes(
                occurredAt,
                new Date(openBreak.breakStartAt),
            );

        const updatedBreak =
            await updateAttendanceBreak(
                openBreak.id,
                {
                    breakEndAt: occurredAt,
                    durationMinutes:
                        Math.max(
                            0,
                            durationMinutes,
                        ),
                },
                tx,
            );

        await createAttendanceEvent(
            {
                attendanceId: attendance.id,
                type: "BREAK_END",
                occurredAt,
                source,
            },
            tx,
        );

        return recalculateAttendance(
            attendance.id,
            tx,
        );
    });
};

export const getAttendance = async ({
    companyId,
    id,
}) => {
    const attendance =
        await findAttendanceById(
            id,
            companyId,
        );

    if (!attendance) {
        throw new AppError(
            "Attendance record not found",
            404,
        );
    }

    return attendance;
};

export const getEmployeeAttendance = async ({
    companyId,
    employeeId,
    from,
    to,
}) => {
    const employee =
        await findEmployeeById(
            employeeId,
            companyId,
        );

    if (!employee) {
        throw new AppError(
            "Employee not found",
            404,
        );
    }

    return findAttendanceForEmployeeRange(
        employeeId,
        companyId,
        startOfDay(from),
        endOfDay(to),
    );
};

export const listAttendance = async ({
    companyId,
    page = 1,
    limit = 20,
    employeeId,
    status,
    approvalStatus,
    from,
    to,
    search,
    sortOrder = "desc",
}) => {
    const where = {};

    if (employeeId) {
        where.employeeId = employeeId;
    }

    if (status) {
        where.status = status;
    }

    if (approvalStatus) {
        where.approvalStatus =
            approvalStatus;
    }

    if (from || to) {
        where.attendanceDate = {};

        if (from) {
            where.attendanceDate.gte =
                startOfDay(from);
        }

        if (to) {
            where.attendanceDate.lte =
                endOfDay(to);
        }
    }

    if (search) {
        where.employee = {
            OR: [
                {
                    firstName: {
                        contains: search,
                        mode: "insensitive",
                    },
                },
                {
                    lastName: {
                        contains: search,
                        mode: "insensitive",
                    },
                },
                {
                    employeeNumber: {
                        contains: search,
                        mode: "insensitive",
                    },
                },
                {
                    email: {
                        contains: search,
                        mode: "insensitive",
                    },
                },
            ],
        };
    }

    const skip = (page - 1) * limit;

    const result =
        await listAttendances({
            companyId,
            where,
            skip,
            take: limit,
            orderBy: {
                attendanceDate: sortOrder,
            },
        });

    return {
        ...result,
        page,
        limit,
        totalPages: Math.ceil(
            result.total / limit,
        ),
    };
};

export const listAttendanceEvents = async ({
    companyId,
    page = 1,
    limit = 20,
    employeeId,
    type,
    source,
    from,
    to,
    sortOrder = "desc",
}) => {
    const where = {};
    if (type) where.type = type;
    if (source) where.source = source;
    if (from || to) {
        where.occurredAt = {};
        if (from) {
            if (Number.isNaN(new Date(from).getTime())) {
                throw new AppError("Invalid event start date", 400);
            }
            where.occurredAt.gte = startOfDay(new Date(from));
        }
        if (to) {
            if (Number.isNaN(new Date(to).getTime())) {
                throw new AppError("Invalid event end date", 400);
            }
            where.occurredAt.lte = endOfDay(new Date(to));
        }
    }
    if (from && to && new Date(from) > new Date(to)) {
        throw new AppError("The event start date must be on or before the end date", 400);
    }
    if (employeeId) {
        where.attendance = { employeeId };
    }

    const skip = (page - 1) * limit;
    const result = await listAttendanceEventsRepository({
        companyId,
        where,
        skip,
        take: limit,
        orderBy: { occurredAt: sortOrder },
    });

    return {
        ...result,
        page,
        limit,
        totalPages: Math.ceil(result.total / limit),
    };
};

export const correctAttendance = async ({
    companyId,
    id,
    data,
    userId,
}) => {
    return prisma.$transaction(
        async (tx) => {
            const attendance =
                await findAttendanceById(
                    id,
                    companyId,
                    tx,
                );

            if (!attendance) {
                throw new AppError(
                    "Attendance record not found",
                    404,
                );
            }

            if (attendance.isLocked) {
                throw new AppError(
                    "Attendance record is locked",
                    409,
                );
            }

            const nextCheckInAt = data.checkInAt !== undefined ? data.checkInAt : attendance.checkInAt;
            const nextCheckOutAt = data.checkOutAt !== undefined ? data.checkOutAt : attendance.checkOutAt;
            if (nextCheckInAt && nextCheckOutAt && new Date(nextCheckOutAt) < new Date(nextCheckInAt)) {
                throw new AppError("Checkout time cannot be before check-in time", 400);
            }

            const updated =
                await updateAttendance(
                    attendance.id,
                    {
                        ...(data.checkInAt !== undefined
                            ? {
                                checkInAt:
                                    data.checkInAt,
                            }
                            : {}),

                        ...(data.checkOutAt !== undefined
                            ? {
                                checkOutAt:
                                    data.checkOutAt,
                            }
                            : {}),

                        ...(data.notes !== undefined
                            ? {
                                notes: data.notes,
                            }
                            : {}),

                        correctionReason: data.reason,
                        status: data.status ?? "CORRECTED",
                        approvalStatus: "PENDING",
                    },
                    tx,
                );

            await createAttendanceEvent(
                {
                    attendanceId: attendance.id,
                    type: "CORRECTION",
                    occurredAt: new Date(),
                    source: "ADMIN",
                    notes: JSON.stringify({
                        userId,
                        reason: data.reason,
                    }),
                },
                tx,
            );

            return recalculateAttendance(
                updated.id,
                tx,
            );
        },
    );
};

export const approveAttendance = async ({
    companyId,
    id,
    approved,
    notes,
}) => {
    const attendance =
        await findAttendanceById(
            id,
            companyId,
        );

    if (!attendance) {
        throw new AppError(
            "Attendance record not found",
            404,
        );
    }

    // Approval locks the record. Deapproval explicitly unlocks it so an
    // authorized administrator can correct it, clear its clock times, or mark
    // it absent. Repeating the same decision is safe and idempotent.
    return updateAttendance(
        id,
        {
            approvalStatus: approved ? "APPROVED" : "REJECTED",
            isLocked: Boolean(approved),
            notes: notes ?? attendance.notes,
        },
    );
};

export const bulkUpdateAttendanceApproval = async ({ companyId, ids, approved, notes }) => {
    const results = [];
    for (const id of ids) {
        try {
            const attendance = await approveAttendance({ companyId, id, approved, notes });
            results.push({ id, success: true, approvalStatus: attendance.approvalStatus });
        } catch (error) {
            results.push({ id, success: false, message: error?.message || "Attendance update failed" });
        }
    }
    return {
        requested: ids.length,
        succeeded: results.filter((item) => item.success).length,
        failed: results.filter((item) => !item.success),
    };
};

export const bulkClearAttendance = async ({ companyId, ids, reason, userId }) => {
    const results = [];
    for (const id of ids) {
        try {
            const attendance = await findAttendanceById(id, companyId);
            if (!attendance) throw new AppError("Attendance record not found", 404);
            // Clearing preserves the attendance row and audit trail. It removes both clock times,
            // records ABSENT, unlocks approved rows, and sends the result back for approval.
            if (attendance.isLocked) {
                await updateAttendance(id, { isLocked: false, approvalStatus: "REJECTED" });
            }
            await correctAttendance({
                companyId,
                id,
                userId,
                data: {
                    checkInAt: null,
                    checkOutAt: null,
                    status: "ABSENT",
                    reason,
                    notes: "Attendance clock times cleared in a batch action.",
                },
            });
            results.push({ id, success: true, status: "ABSENT", approvalStatus: "PENDING" });
        } catch (error) {
            results.push({ id, success: false, message: error?.message || "Attendance clear failed" });
        }
    }
    return {
        requested: ids.length,
        succeeded: results.filter((item) => item.success).length,
        failed: results.filter((item) => !item.success),
    };
};

export const createAttendanceRecord = async ({ companyId, employeeId, attendanceDate, status = "INCOMPLETE", windows = {}, actorUserId }) => {
    const date = startOfDay(new Date(attendanceDate));
    if (Number.isNaN(date.getTime())) throw new AppError("A valid attendance date is required", 400, "INVALID_ATTENDANCE_DATE");
    const employee = await findEmployeeById(employeeId, companyId);
    if (!employee) throw new AppError("Employee not found in the selected company", 404, "EMPLOYEE_NOT_FOUND");
    const existing = await findAttendanceByEmployeeAndDate(employeeId, date);
    if (existing) throw new AppError("An attendance record already exists for this employee and date", 409, "ATTENDANCE_ALREADY_EXISTS");
    const clockWindows = normalizeAttendanceClockWindows(windows, date);
    const created = await createAttendance({ companyId, employeeId, attendanceDate: date, status, approvalStatus: "PENDING", ...clockWindows });
    await writeAudit(prisma, { companyId, actorUserId, action: "CREATE", module: "attendance", resource: "attendance", resourceId: created.id, metadata: { employeeId, attendanceDate: date.toISOString(), status, clockWindowsConfigured: Boolean(clockWindows.checkInWindowStartAt || clockWindows.checkOutWindowStartAt) } });
    return created;
};

export const updateAttendanceClockWindows = async ({ companyId, id, windows, actorUserId }) => {
    const attendance = await findAttendanceById(id, companyId);
    if (!attendance) throw new AppError("Attendance record not found", 404, "ATTENDANCE_NOT_FOUND");
    if (attendance.isLocked) throw new AppError("Deapprove this attendance record before changing its clocking windows", 409, "ATTENDANCE_LOCKED");
    const clockWindows = normalizeAttendanceClockWindows(windows, attendance.attendanceDate);
    const updated = await updateAttendance(id, clockWindows);
    const auditWindows = Object.fromEntries(Object.entries(clockWindows).map(([key, value]) => [key, value ? value.toISOString() : null]));
    await writeAudit(prisma, { companyId: attendance.companyId, actorUserId, action: "UPDATE", module: "attendance", resource: "attendance_clock_windows", resourceId: id, metadata: { clockWindows: auditWindows } });
    return updated;
};

export const bulkUpdateAttendanceClockWindows = async ({ companyId, items, actorUserId }) => prisma.$transaction(async (tx) => {
    const ids = items.map((item) => item.id);
    const records = await tx.attendance.findMany({ where: { id: { in: ids }, ...(companyId ? { companyId } : {}) }, select: { id: true, companyId: true, attendanceDate: true, isLocked: true } });
    if (records.length !== ids.length) throw new AppError("One or more attendance records were not found", 404, "ATTENDANCE_NOT_FOUND");
    if (records.some((record) => record.isLocked)) throw new AppError("Deapprove locked records before changing their clocking windows", 409, "ATTENDANCE_LOCKED");
    const byId = new Map(records.map((record) => [record.id, record]));
    for (const item of items) {
        const record = byId.get(item.id);
        const clockWindows = normalizeAttendanceClockWindows(item.windows, record.attendanceDate);
        await tx.attendance.update({ where: { id: item.id }, data: clockWindows });
    }
    const companies = [...new Set(records.map((record) => record.companyId))];
    for (const targetCompanyId of companies) {
        const companyRecordIds = records.filter((record) => record.companyId === targetCompanyId).map((record) => record.id);
        await writeAudit(tx, { companyId: targetCompanyId, actorUserId, action: "UPDATE", module: "attendance", resource: "attendance_clock_windows_batch", metadata: { attendanceIds: companyRecordIds, count: companyRecordIds.length } });
    }
    return { updated: records.length };
});

export const bulkDeleteAttendance = async ({ ids, reason, actorUserId, ipAddress, userAgent }) => prisma.$transaction(async (tx) => {
    const uniqueIds = [...new Set(ids)];
    const records = await tx.attendance.findMany({ where: { id: { in: uniqueIds } }, select: { id: true, companyId: true, employeeId: true, attendanceDate: true, status: true, approvalStatus: true } });
    if (records.length !== uniqueIds.length) throw new AppError("One or more selected attendance records were not found; nothing was deleted", 404, "ATTENDANCE_NOT_FOUND");
    await tx.attendance.deleteMany({ where: { id: { in: uniqueIds } } });
    const companyIds = [...new Set(records.map((record) => record.companyId))];
    for (const targetCompanyId of companyIds) {
        const companyRecords = records.filter((record) => record.companyId === targetCompanyId);
        await writeAudit(tx, { companyId: targetCompanyId, actorUserId, action: "DELETE", module: "attendance", resource: "attendance_batch", ipAddress, userAgent, metadata: { count: companyRecords.length, attendance: companyRecords.map(({ id, employeeId, attendanceDate, status, approvalStatus }) => ({ id, employeeId, attendanceDate: attendanceDate.toISOString(), status, approvalStatus })), reason } });
    }
    return { deleted: records.length };
});

export const generateEmployeeAttendance = async ({
    companyId,
    employeeId,
    from,
    to,
}) => {
    const employee =
        await findEmployeeById(
            employeeId,
            companyId,
        );

    if (!employee) {
        throw new AppError(
            "Employee not found",
            404,
        );
    }

    const results = [];

    let current = startOfDay(from);

    const end = startOfDay(to);

    while (
        current <= end
    ) {
        const context =
            await getAttendanceContext(
                companyId,
                employeeId,
                current,
            );

        let attendance =
            await findAttendanceByEmployeeAndDate(
                employeeId,
                current,
            );

        if (!attendance) {
            if (context.holiday) {
                attendance =
                    await createAttendance({
                        companyId,
                        employeeId,
                        attendanceDate: current,
                        shiftId: null,
                        scheduleId: null,
                        scheduledStartAt: null,
                        scheduledEndAt: null,
                        scheduledMinutes: null,
                        status: "HOLIDAY",
                    });
            } else if (
                !context.scheduleDay
            ) {
                attendance =
                    await createAttendance({
                        companyId,
                        employeeId,
                        attendanceDate: current,
                        status: "REST_DAY",
                    });
            } else if (
                context.scheduleDay
                    .isWorkingDay === false
            ) {
                attendance =
                    await createAttendance({
                        companyId,
                        employeeId,
                        attendanceDate: current,
                        shiftId:
                            context.shiftWindow?.shift
                                ?.id ?? null,
                        scheduleId:
                            context.assignment
                                ?.scheduleId ?? null,
                        scheduledStartAt:
                            context.shiftWindow
                                ?.scheduledStartAt ??
                            null,
                        scheduledEndAt:
                            context.shiftWindow
                                ?.scheduledEndAt ??
                            null,
                        status: "REST_DAY",
                    });
            } else {
                attendance =
                    await createAttendance({
                        companyId,
                        employeeId,
                        attendanceDate: current,
                        shiftId:
                            context.shiftWindow?.shift
                                ?.id ?? null,
                        scheduleId:
                            context.assignment
                                ?.scheduleId ?? null,
                        scheduledStartAt:
                            context.shiftWindow
                                ?.scheduledStartAt ??
                            null,
                        scheduledEndAt:
                            context.shiftWindow
                                ?.scheduledEndAt ??
                            null,
                        scheduledMinutes:
                            context.shiftWindow
                                ?.scheduledStartAt &&
                                context.shiftWindow
                                    ?.scheduledEndAt
                                ? differenceInMinutes(
                                    context.shiftWindow
                                        .scheduledEndAt,
                                    context.shiftWindow
                                        .scheduledStartAt,
                                )
                                : null,
                        // A missing record is ABSENT only after the scheduled shift/day has ended.
                        // Processing today's attendance before shift end must not prematurely mark staff absent.
                        status: new Date() > (context.shiftWindow?.scheduledEndAt ?? endOfDay(current))
                            ? "ABSENT"
                            : "INCOMPLETE",
                    });
            }
        }

        results.push(attendance);

        current = addDays(
            current,
            1,
        );
    }

    return results;
};

export const getAttendanceReport = async ({
    companyId,
    from,
    to,
    employeeId,
    departmentId,
    status,
}) => {
    const records =
        await findAttendanceRange({
            companyId,
            from: startOfDay(from),
            to: endOfDay(to),
            employeeId,
            departmentId,
            status,
        });

    const summary = {
        total: records.length,
        present: 0,
        late: 0,
        absent: 0,
        halfDay: 0,
        onLeave: 0,
        holidays: 0,
        restDays: 0,
        incomplete: 0,
        corrected: 0,
        workedMinutes: 0,
        lateMinutes: 0,
        earlyDepartureMinutes: 0,
        breakMinutes: 0,
    };

    for (const record of records) {
        summary.workedMinutes +=
            record.workedMinutes ?? 0;

        summary.lateMinutes +=
            record.lateMinutes ?? 0;

        summary.earlyDepartureMinutes +=
            record.earlyDepartureMinutes ?? 0;

        summary.breakMinutes +=
            record.breakMinutes ?? 0;

        switch (record.status) {
            case "PRESENT":
                summary.present++;
                break;

            case "LATE":
                summary.late++;
                break;

            case "ABSENT":
                summary.absent++;
                break;

            case "HALF_DAY":
                summary.halfDay++;
                break;

            case "ON_LEAVE":
                summary.onLeave++;
                break;

            case "HOLIDAY":
                summary.holidays++;
                break;

            case "REST_DAY":
                summary.restDays++;
                break;

            case "INCOMPLETE":
                summary.incomplete++;
                break;

            case "CORRECTED":
                summary.corrected++;
                break;

            default:
                break;
        }
    }

    summary.workedHours = Number(
        (
            summary.workedMinutes / 60
        ).toFixed(2),
    );

    return {
        from,
        to,
        filters: {
            employeeId,
            departmentId,
            status,
        },
        summary,
        records,
    };
};


// Minimal employee names for attendance screens. This is not a general employee directory.
export const listAttendanceEmployeeOptions = async ({ companyId, page = 1, limit = 100 }) => {
    const safePage = Math.max(1, Number(page) || 1);
    const safeLimit = Math.min(500, Math.max(1, Number(limit) || 100));
    const where = {
        ...(companyId ? { companyId } : {}),
        employmentStatus: "ACTIVE",
    };
    const [items, total] = await prisma.$transaction([
        prisma.employee.findMany({ where, select: { id: true, companyId: true, employeeNumber: true, firstName: true, lastName: true, employmentStatus: true }, orderBy: [{ firstName: "asc" }, { lastName: "asc" }], skip: (safePage - 1) * safeLimit, take: safeLimit }),
        prisma.employee.count({ where }),
    ]);
    return { items, page: safePage, limit: safeLimit, total, totalPages: Math.ceil(total / safeLimit) };
};
