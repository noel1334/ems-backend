import asyncHandler from "../../common/utils/asyncHandler.js";
import prisma from "../../config/database.js";
import AppError from "../../common/errors/AppError.js";
import { normalizeAttendanceClockWindows } from "./attendance.service.js";

const parseMonth = (value) => {
  if (!/^\d{4}-\d{2}$/.test(String(value || ""))) throw new AppError("Select a valid month", 400, "INVALID_MONTH");
  const [year, month] = value.split("-").map(Number);
  if (month < 1 || month > 12) throw new AppError("Select a valid month", 400, "INVALID_MONTH");
  return { start: new Date(Date.UTC(year, month - 1, 1)), end: new Date(Date.UTC(year, month, 1)), days: new Date(Date.UTC(year, month, 0)).getUTCDate() };
};

export const getBulkAttendanceContext = asyncHandler(async (req, res) => {
  const { companyId, departmentId, month } = req.query;
  if (!companyId || !departmentId || !month) throw new AppError("Company, department and month are required", 400, "BULK_ATTENDANCE_FILTERS_REQUIRED");
  const range = parseMonth(String(month));
  const [company, department, employees] = await Promise.all([
    prisma.company.findUnique({ where: { id: String(companyId) }, select: { id: true, name: true } }),
    prisma.department.findFirst({ where: { id: String(departmentId), companyId: String(companyId), isActive: true }, select: { id: true, name: true } }),
    prisma.employee.findMany({ where: { companyId: String(companyId), departmentId: String(departmentId), employmentStatus: "ACTIVE" }, orderBy: [{ firstName: "asc" }, { lastName: "asc" }], select: { id: true, employeeNumber: true, firstName: true, middleName: true, lastName: true } }),
  ]);
  if (!company) throw new AppError("Company not found", 404, "COMPANY_NOT_FOUND");
  if (!department) throw new AppError("Department does not belong to the selected company", 404, "DEPARTMENT_NOT_FOUND");
  const ids = employees.map((e) => e.id);
  const [records, leaves, holidays] = await Promise.all([
    prisma.attendance.findMany({ where: { companyId: company.id, employeeId: { in: ids }, attendanceDate: { gte: range.start, lt: range.end } }, select: { id: true, employeeId: true, attendanceDate: true, status: true, isLocked: true, approvalStatus: true } }),
    prisma.leaveRequest.findMany({ where: { companyId: company.id, employeeId: { in: ids }, status: "APPROVED", startDate: { lt: range.end }, endDate: { gte: range.start } }, select: { employeeId: true, startDate: true, endDate: true, durationType: true, halfDayPeriod: true } }),
    prisma.holiday.findMany({ where: { companyId: company.id, isActive: true, date: { gte: range.start, lt: range.end } }, select: { date: true, name: true } }).catch(() => []),
  ]);
  res.json({ success: true, data: { company, department, days: range.days, employees, records, leaves, holidays } });
});

export const saveBulkAttendance = asyncHandler(async (req, res) => {
  const { companyId, departmentId, month, entries } = req.body || {};
  if (!companyId || !departmentId || !month || !Array.isArray(entries) || !entries.length) throw new AppError("Company, department, month and attendance entries are required", 400, "INVALID_BULK_ATTENDANCE");
  if (entries.length > 5000) throw new AppError("Too many attendance entries in one batch", 400, "BULK_ATTENDANCE_LIMIT");
  const range = parseMonth(String(month));
  const department = await prisma.department.findFirst({ where: { id: String(departmentId), companyId: String(companyId), isActive: true }, select: { id: true } });
  if (!department) throw new AppError("Department does not belong to the selected company", 404, "DEPARTMENT_NOT_FOUND");
  const employeeIds = [...new Set(entries.map((e) => String(e.employeeId || "")))];
  const employees = await prisma.employee.findMany({ where: { id: { in: employeeIds }, companyId: String(companyId), departmentId: String(departmentId), employmentStatus: "ACTIVE" }, select: { id: true } });
  if (employees.length !== employeeIds.length) throw new AppError("One or more employees are not active members of this department", 400, "INVALID_DEPARTMENT_EMPLOYEE");
  const saved = await prisma.$transaction(async (tx) => {
    let created = 0, updated = 0, skipped = 0;
    for (const entry of entries) {
      const status = String(entry.status || "").toUpperCase();
      if (!["PRESENT", "ABSENT"].includes(status)) throw new AppError("Only Present or Absent can be bulk-recorded", 400, "INVALID_ATTENDANCE_STATUS");
      const date = new Date(`${entry.date}T00:00:00.000Z`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(entry.date)) || Number.isNaN(date.getTime()) || date < range.start || date >= range.end) throw new AppError("An attendance date is outside the selected month", 400, "INVALID_ATTENDANCE_DATE");
      const leave = await tx.leaveRequest.findFirst({ where: { companyId: String(companyId), employeeId: entry.employeeId, status: "APPROVED", startDate: { lte: new Date(date.getTime() + 86400000 - 1) }, endDate: { gte: date } }, select: { id: true, durationType: true } });
      if (leave) { skipped++; continue; }
      const holiday = await tx.holiday.findFirst({ where: { companyId: String(companyId), isActive: true, date: { gte: date, lt: new Date(date.getTime() + 86400000) } }, select: { id: true } });
      if (holiday) { skipped++; continue; }
      const existing = await tx.attendance.findUnique({ where: { employeeId_attendanceDate: { employeeId: entry.employeeId, attendanceDate: date } } });
      if (existing?.isLocked || existing?.approvalStatus === "APPROVED" || ["ON_LEAVE", "HOLIDAY", "REST_DAY"].includes(existing?.status)) { skipped++; continue; }
      const windows = normalizeAttendanceClockWindows(entry.windows || {}, date);
      const data = { status, approvalStatus: "APPROVED", checkInAt: status === "PRESENT" ? existing?.checkInAt ?? date : null, checkOutAt: status === "PRESENT" ? existing?.checkOutAt ?? null : null, notes: `Super Admin monthly bulk attendance (${month})`, ...windows };
      if (existing) { await tx.attendance.update({ where: { id: existing.id }, data }); updated++; }
      else { await tx.attendance.create({ data: { companyId: String(companyId), employeeId: entry.employeeId, attendanceDate: date, approvalStatus: "APPROVED", ...data } }); created++; }
    }
    return { created, updated, skipped };
  }, { timeout: 120000, maxWait: 10000 });
  res.json({ success: true, message: "Monthly attendance batch saved", data: saved });
});
