import { Prisma } from "@prisma/client";
import Decimal from "decimal.js";
import prisma from "../../config/database.js";
import AppError from "../../common/errors/AppError.js";
import { writeAudit } from "../../common/utils/audit.js";

const dateStart = (value) => new Date(`${value}T00:00:00.000Z`);
const dateEnd = (value) => new Date(`${value}T23:59:59.999Z`);
const decimalText = (value) => new Decimal(value ?? 0).toFixed(2);
const lockedPayrollStatuses = ["PROCESSING", "CALCULATED", "APPROVED", "FINALIZED", "PARTIALLY_PAID", "PAID"];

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
  catalogId: row.catalogId ?? null,
  catalogName: row.catalogName ?? null,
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
    where: { companyId, deletedAt: null, startDate: { lte: end }, endDate: { gte: start }, status: { in: lockedPayrollStatuses } },
    select: { id: true, name: true, status: true, recalculationPending: true },
  });
  if (!period) return;
  if (period.status === "PROCESSING") {
    throw new AppError(`Payroll period "${period.name}" is currently processing. Add the bonus after processing completes.`, 409);
  }
  // Late bonuses are allowed for an already-reviewed/closed period. They remain
  // unassigned until an authorized administrator reopens and recalculates payroll.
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
          catalogId: input.catalogId || null,
          catalogName: input.catalogName || null,
          isTaxable: settings.isTaxable,
          isPensionable: settings.isPensionable,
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
  if (!["PENDING", "REJECTED", "APPROVED"].includes(row.status) || row.payrollPeriodId) throw new AppError("Only unpaid bonuses that have not entered payroll can be removed.", 409);
  await tx.dailyBonus.delete({ where: { id } });
  await writeAudit(tx, { companyId, actorUserId: actorId, action: "DELETE", module: "payroll", resource: "daily_bonus", resourceId: id, metadata: { employeeId: row.employeeId, amount: decimalText(row.amount), status: row.status } });
  return { id, deleted: true };
}, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });


const mapCatalog = (row) => ({
  id: row.id, name: row.name, description: row.description, category: row.category,
  defaultAmount: decimalText(row.defaultAmount), maximumAmount: row.maximumAmount == null ? null : decimalText(row.maximumAmount),
  isTaxable: row.isTaxable, isPensionable: row.isPensionable, isActive: row.isActive,
  assignedCount: row._count?.bonuses ?? undefined, createdAt: row.createdAt, updatedAt: row.updatedAt,
});

export const listDailyBonusCatalog = async (companyId, includeInactive = true) => {
  const rows = await prisma.dailyBonusCatalog.findMany({
    where: { companyId, ...(includeInactive ? {} : { isActive: true }) },
    include: { _count: { select: { bonuses: true } } },
    orderBy: [{ isActive: "desc" }, { category: "asc" }, { name: "asc" }],
  });
  return rows.map(mapCatalog);
};

export const createDailyBonusCatalog = async (companyId, actorId, input) => {
  if (input.maximumAmount != null && new Decimal(input.maximumAmount).lt(input.defaultAmount)) throw new AppError("Maximum amount cannot be lower than the default amount.", 400);
  const row = await prisma.dailyBonusCatalog.create({ data: {
    companyId, name: input.name.trim(), description: input.description?.trim() || null,
    category: input.category || "GENERAL", defaultAmount: decimalText(input.defaultAmount),
    maximumAmount: input.maximumAmount == null ? null : decimalText(input.maximumAmount),
    isTaxable: input.isTaxable ?? true, isPensionable: input.isPensionable ?? false,
  }, include: { _count: { select: { bonuses: true } } } });
  await writeAudit(prisma, { companyId, actorUserId: actorId, action: "CREATE", module: "payroll", resource: "daily_bonus_catalog", resourceId: row.id, metadata: { name: row.name, category: row.category } });
  return mapCatalog(row);
};

export const updateDailyBonusCatalog = async (companyId, actorId, id, input) => {
  const current = await prisma.dailyBonusCatalog.findFirst({ where: { id, companyId } });
  if (!current) throw new AppError("Bonus catalogue item not found.", 404);
  const nextDefault = input.defaultAmount ?? current.defaultAmount;
  const nextMaximum = input.maximumAmount === undefined ? current.maximumAmount : input.maximumAmount;
  if (nextMaximum != null && new Decimal(nextMaximum).lt(nextDefault)) throw new AppError("Maximum amount cannot be lower than the default amount.", 400);
  const row = await prisma.dailyBonusCatalog.update({ where: { id }, data: {
    ...(input.name !== undefined ? { name: input.name.trim() } : {}),
    ...(input.description !== undefined ? { description: input.description?.trim() || null } : {}),
    ...(input.category !== undefined ? { category: input.category } : {}),
    ...(input.defaultAmount !== undefined ? { defaultAmount: decimalText(input.defaultAmount) } : {}),
    ...(input.maximumAmount !== undefined ? { maximumAmount: input.maximumAmount == null ? null : decimalText(input.maximumAmount) } : {}),
    ...(input.isTaxable !== undefined ? { isTaxable: input.isTaxable } : {}),
    ...(input.isPensionable !== undefined ? { isPensionable: input.isPensionable } : {}),
    ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
  }, include: { _count: { select: { bonuses: true } } } });
  await writeAudit(prisma, { companyId, actorUserId: actorId, action: "UPDATE", module: "payroll", resource: "daily_bonus_catalog", resourceId: id, metadata: { name: row.name, isActive: row.isActive } });
  return mapCatalog(row);
};

export const deleteDailyBonusCatalog = async (companyId, actorId, id) => prisma.$transaction(async (tx) => {
  const row = await tx.dailyBonusCatalog.findFirst({ where: { id, companyId }, include: { _count: { select: { bonuses: true } } } });
  if (!row) throw new AppError("Bonus catalogue item not found.", 404);
  if (row._count.bonuses > 0) throw new AppError("This bonus type has assignment history. Deactivate it instead so historical records remain intact.", 409);
  await tx.dailyBonusCatalog.delete({ where: { id } });
  await writeAudit(tx, { companyId, actorUserId: actorId, action: "DELETE", module: "payroll", resource: "daily_bonus_catalog", resourceId: id, metadata: { name: row.name } });
  return { id, deleted: true };
});

const validateCatalogAmount = (catalog, amount) => {
  const value = new Decimal(amount);
  if (!value.isFinite() || value.lte(0)) throw new AppError("Bonus amount must be greater than zero.", 400);
  if (catalog.maximumAmount && value.gt(catalog.maximumAmount)) throw new AppError(`Amount exceeds the maximum allowed for ${catalog.name}.`, 400);
  return value.toFixed(2);
};

export const assignDailyBonusBatch = async (companyId, actorId, input) => {
  const settings = await prisma.dailyBonusSetting.findUnique({ where: { companyId } });
  if (!settings?.enabled) throw new AppError("Daily Bonus is disabled for this company.", 409);
  const catalog = await prisma.dailyBonusCatalog.findFirst({ where: { id: input.catalogId, companyId, isActive: true } });
  if (!catalog) throw new AppError("Choose an active bonus catalogue item.", 404);
  const ids = [...new Set(input.entries.map((entry) => entry.employeeId))];
  if (ids.length !== input.entries.length) throw new AppError("An employee can only appear once in a batch assignment.", 400);
  const employees = await prisma.employee.findMany({ where: { companyId, id: { in: ids }, employmentStatus: "ACTIVE" }, select: { id: true } });
  if (employees.length !== ids.length) throw new AppError("One or more selected employees are not active members of this company.", 400);
  let result;
  try {
    result = await prisma.$transaction(async (tx) => {
    await ensureDateIsNotLocked(tx, companyId, input.bonusDate);
    const status = settings.requiresApproval ? "PENDING" : "APPROVED";
    const created = [];
    for (const entry of input.entries) {
      const amount = validateCatalogAmount(catalog, entry.amount ?? input.amount ?? catalog.defaultAmount);
      const row = await tx.dailyBonus.create({ data: {
        companyId, employeeId: entry.employeeId, catalogId: catalog.id, catalogName: catalog.name,
        isTaxable: catalog.isTaxable, isPensionable: catalog.isPensionable,
        bonusDate: dateStart(input.bonusDate), amount, description: input.description?.trim() || catalog.description || null,
        status, createdByUserId: actorId || null,
        approvedByUserId: status === "APPROVED" ? (actorId || null) : null,
        approvedAt: status === "APPROVED" ? new Date() : null,
      } });
      created.push(row);
      await writeAudit(tx, { companyId, actorUserId: actorId, action: "CREATE", module: "payroll", resource: "daily_bonus", resourceId: row.id, metadata: { event: "BATCH_ASSIGNMENT", catalogId: catalog.id, employeeId: row.employeeId, amount, bonusDate: input.bonusDate, status } });
    }
    return created;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  } catch (error) {
    if (error?.code === "P2002") throw new AppError("At least one selected employee already has a bonus for this date. No records from this batch were saved.", 409);
    throw error;
  }
  return { created: result.length, totalAmount: decimalText(result.reduce((sum, row) => sum.plus(row.amount), new Decimal(0))), items: result };
};

export const updateDailyBonus = async (companyId, actorId, id, input) => prisma.$transaction(async (tx) => {
  const row = await tx.dailyBonus.findFirst({ where: { id, companyId } });
  if (!row) throw new AppError("Daily bonus entry not found.", 404);
  if (!["PENDING", "REJECTED", "APPROVED"].includes(row.status) || row.payrollPeriodId) throw new AppError("Only unpaid bonuses that have not entered payroll can be edited.", 409);
  await ensureDateIsNotLocked(tx, companyId, input.bonusDate ?? row.bonusDate.toISOString().slice(0, 10));
  if (input.amount !== undefined && row.catalogId) {
    const catalog = await tx.dailyBonusCatalog.findFirst({ where: { id: row.catalogId, companyId } });
    if (catalog) validateCatalogAmount(catalog, input.amount);
  }
  const updated = await tx.dailyBonus.update({ where: { id }, data: {
    ...(input.bonusDate ? { bonusDate: dateStart(input.bonusDate) } : {}),
    ...(input.amount !== undefined ? { amount: decimalText(input.amount) } : {}),
    ...(input.description !== undefined ? { description: input.description?.trim() || null } : {}),
    ...(row.status === "APPROVED" ? { status: "PENDING", approvedByUserId: null, approvedAt: null } : {}),
  }, include: { employee: { select: { id: true, employeeNumber: true, firstName: true, lastName: true, department: { select: { id: true, name: true } } } } } });
  await writeAudit(tx, { companyId, actorUserId: actorId, action: "UPDATE", module: "payroll", resource: "daily_bonus", resourceId: id, metadata: { event: "BONUS_EDITED", before: { amount: decimalText(row.amount), bonusDate: row.bonusDate }, after: { amount: decimalText(updated.amount), bonusDate: updated.bonusDate } } });
  return mapEntry(updated);
}, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
