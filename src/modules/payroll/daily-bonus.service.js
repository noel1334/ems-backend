import { Prisma } from "@prisma/client";
import Decimal from "decimal.js";
import prisma from "../../config/database.js";
import AppError from "../../common/errors/AppError.js";
import { writeAudit } from "../../common/utils/audit.js";

const dateStart = (value) => new Date(`${value}T00:00:00.000Z`);
const dateEnd = (value) => new Date(`${value}T23:59:59.999Z`);
const decimalText = (value) => new Decimal(value ?? 0).toFixed(2);
const lockedPayrollStatuses = ["PROCESSING", "CALCULATED", "APPROVED", "FINALIZED", "PAID"];

const mapSettings = (row) => ({
  enabled: row.enabled,
  mode: row.mode,
  dailyRate: decimalText(row.dailyRate),
  requiresApproval: row.requiresApproval,
  isTaxable: row.isTaxable,
  isPensionable: row.isPensionable,
  updatedAt: row.updatedAt,
});

const mapEntry = (row) => ({
  id: row.id,
  employeeId: row.employeeId,
  employee: row.employee ? {
    id: row.employee.id,
    employeeNumber: row.employee.employeeNumber,
    firstName: row.employee.firstName,
    lastName: row.employee.lastName,
    department: row.employee.department ? { id: row.employee.department.id, name: row.employee.department.name } : null,
  } : null,
  bonusDate: row.bonusDate,
  amount: decimalText(row.amount),
  description: row.description,
  rejectionReason: row.rejectionReason ?? null,
  status: row.status,
  payrollPeriodId: row.payrollPeriodId,
  createdByUserId: row.createdByUserId,
  approvedByUserId: row.approvedByUserId,
  approvedAt: row.approvedAt,
  createdAt: row.createdAt,
});

export const getDailyBonusSettings = async (companyId) => {
  const row = await prisma.dailyBonusSetting.upsert({
    where: { companyId },
    update: {},
    create: { companyId },
  });
  return mapSettings(row);
};

export const updateDailyBonusSettings = async (companyId, actorId, input) => {
  if (input.enabled && input.mode === "ATTENDANCE_RATE" && Number(input.dailyRate) <= 0) {
    throw new AppError("Set a daily rate greater than zero before enabling attendance-rate bonuses.", 400);
  }
  const updated = await prisma.$transaction(async (tx) => {
    const row = await tx.dailyBonusSetting.upsert({
      where: { companyId },
      update: {
        enabled: input.enabled,
        mode: input.mode,
        dailyRate: decimalText(input.dailyRate),
        requiresApproval: input.requiresApproval,
        isTaxable: input.isTaxable,
        isPensionable: input.isPensionable,
      },
      create: {
        companyId,
        enabled: input.enabled,
        mode: input.mode,
        dailyRate: decimalText(input.dailyRate),
        requiresApproval: input.requiresApproval,
        isTaxable: input.isTaxable,
        isPensionable: input.isPensionable,
      },
    });
    await writeAudit(tx, {
      companyId, actorUserId: actorId, action: "UPDATE", module: "payroll",
      resource: "daily_bonus_settings", resourceId: row.id,
      metadata: { enabled: row.enabled, mode: row.mode, dailyRate: decimalText(row.dailyRate), requiresApproval: row.requiresApproval, isTaxable: row.isTaxable, isPensionable: row.isPensionable },
    });
    return row;
  });
  return mapSettings(updated);
};

const ensureDateIsNotLocked = async (tx, companyId, value) => {
  const start = dateStart(value);
  const end = dateEnd(value);
  const period = await tx.payrollPeriod.findFirst({
    where: {
      companyId,
      deletedAt: null,
      startDate: { lte: end },
      endDate: { gte: start },
      status: { in: lockedPayrollStatuses },
    },
    select: { id: true, name: true, status: true },
  });
  if (period) {
    throw new AppError(`This date belongs to payroll period "${period.name}" which is already calculated or closed. Use a future payroll adjustment instead.`, 409);
  }
};

export const listDailyBonuses = async (companyId, query) => {
  const where = {
    companyId,
    ...(query.status ? { status: query.status } : {}),
    ...(query.employeeId ? { employeeId: query.employeeId } : {}),
    ...(query.from || query.to ? { bonusDate: {
      ...(query.from ? { gte: dateStart(query.from) } : {}),
      ...(query.to ? { lte: dateEnd(query.to) } : {}),
    } } : {}),
  };
  const [items, total, grouped] = await prisma.$transaction([
    prisma.dailyBonus.findMany({
      where,
      include: { employee: { select: { id: true, employeeNumber: true, firstName: true, lastName: true, department: { select: { id: true, name: true } } } } },
      orderBy: [{ bonusDate: "desc" }, { createdAt: "desc" }],
      skip: (query.page - 1) * query.limit,
      take: query.limit,
    }),
    prisma.dailyBonus.count({ where }),
    prisma.dailyBonus.groupBy({ by: ["status"], where, _count: { _all: true }, _sum: { amount: true } }),
  ]);
  const summary = Object.fromEntries(["PENDING", "APPROVED", "REJECTED", "PAID"].map((status) => {
    const row = grouped.find((item) => item.status === status);
    return [status.toLowerCase(), { count: row?._count?._all ?? 0, amount: decimalText(row?._sum?.amount) }];
  }));
  return { items: items.map(mapEntry), pagination: { page: query.page, limit: query.limit, total, pages: Math.ceil(total / query.limit) }, summary };
};

export const createDailyBonus = async (companyId, actorId, input) => {
  const settings = await prisma.dailyBonusSetting.findUnique({ where: { companyId } });
  if (!settings?.enabled) throw new AppError("Daily Bonus is disabled for this company. Ask an administrator to enable it first.", 409);
  const employee = await prisma.employee.findFirst({ where: { id: input.employeeId, companyId }, select: { id: true, employmentStatus: true } });
  if (!employee) throw new AppError("Employee was not found in this company.", 404);
  if (employee.employmentStatus !== "ACTIVE") throw new AppError("Daily bonuses can only be recorded for active employees.", 409);

  try {
    return await prisma.$transaction(async (tx) => {
      await ensureDateIsNotLocked(tx, companyId, input.bonusDate);
      const status = settings.requiresApproval ? "PENDING" : "APPROVED";
      const row = await tx.dailyBonus.create({
        data: {
          companyId,
          employeeId: input.employeeId,
          bonusDate: dateStart(input.bonusDate),
          amount: decimalText(input.amount),
          description: input.description || null,
          status,
          createdByUserId: actorId || null,
          approvedByUserId: status === "APPROVED" ? (actorId || null) : null,
          approvedAt: status === "APPROVED" ? new Date() : null,
        },
        include: { employee: { select: { id: true, employeeNumber: true, firstName: true, lastName: true, department: { select: { id: true, name: true } } } } },
      });
      await writeAudit(tx, { companyId, actorUserId: actorId, action: "CREATE", module: "payroll", resource: "daily_bonus", resourceId: row.id, metadata: { employeeId: row.employeeId, bonusDate: row.bonusDate, amount: decimalText(row.amount), status: row.status } });
      return mapEntry(row);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  } catch (error) {
    if (error?.code === "P2002") throw new AppError("A daily bonus already exists for this employee on that date. Edit or remove the existing pending entry instead of duplicating it.", 409);
    throw error;
  }
};

export const approveDailyBonus = async (companyId, actorId, id) => prisma.$transaction(async (tx) => {
  const row = await tx.dailyBonus.findFirst({ where: { id, companyId } });
  if (!row) throw new AppError("Daily bonus entry not found.", 404);
  if (row.status !== "PENDING" || row.payrollPeriodId) throw new AppError("Only unassigned pending bonuses can be approved.", 409);
  await ensureDateIsNotLocked(tx, companyId, row.bonusDate.toISOString().slice(0, 10));
  const updated = await tx.dailyBonus.update({ where: { id }, data: { status: "APPROVED", approvedByUserId: actorId || null, approvedAt: new Date() }, include: { employee: { select: { id: true, employeeNumber: true, firstName: true, lastName: true, department: { select: { id: true, name: true } } } } } });
  await writeAudit(tx, { companyId, actorUserId: actorId, action: "APPROVE", module: "payroll", resource: "daily_bonus", resourceId: id, metadata: { employeeId: row.employeeId, amount: decimalText(row.amount) } });
  return mapEntry(updated);
}, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

export const rejectDailyBonus = async (companyId, actorId, id, reason) => prisma.$transaction(async (tx) => {
  const row = await tx.dailyBonus.findFirst({ where: { id, companyId } });
  if (!row) throw new AppError("Daily bonus entry not found.", 404);
  if (row.status !== "PENDING" || row.payrollPeriodId) throw new AppError("Only unassigned pending bonuses can be rejected.", 409);
  const updated = await tx.dailyBonus.update({ where: { id }, data: { status: "REJECTED", rejectionReason: reason }, include: { employee: { select: { id: true, employeeNumber: true, firstName: true, lastName: true, department: { select: { id: true, name: true } } } } } });
  await writeAudit(tx, { companyId, actorUserId: actorId, action: "UPDATE", module: "payroll", resource: "daily_bonus", resourceId: id, metadata: { event: "BONUS_REJECTED", employeeId: row.employeeId, amount: decimalText(row.amount), reason } });
  return mapEntry(updated);
}, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

export const deleteDailyBonus = async (companyId, actorId, id) => prisma.$transaction(async (tx) => {
  const row = await tx.dailyBonus.findFirst({ where: { id, companyId } });
  if (!row) throw new AppError("Daily bonus entry not found.", 404);
  if (!["PENDING", "REJECTED"].includes(row.status) || row.payrollPeriodId) throw new AppError("Only pending or rejected bonuses that have not entered payroll can be removed.", 409);
  await tx.dailyBonus.delete({ where: { id } });
  await writeAudit(tx, { companyId, actorUserId: actorId, action: "DELETE", module: "payroll", resource: "daily_bonus", resourceId: id, metadata: { employeeId: row.employeeId, amount: decimalText(row.amount), status: row.status } });
  return { id, deleted: true };
}, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
