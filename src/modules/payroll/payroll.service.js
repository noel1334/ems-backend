import { Prisma } from "@prisma/client";
import { writeAudit } from "../../common/utils/audit.js";
import Decimal from "decimal.js";
import { addDays, differenceInCalendarDays, startOfDay } from "date-fns";

import prisma from "../../config/database.js";
import AppError from "../../common/errors/AppError.js";
import { calculatePayrollAmounts } from "./payroll.calculation.js";

import {
  mapEmployeeSalary,
  mapPayrollPeriod,
  mapPayrollPeriodSummary,
  mapPayrollStructure,
  mapPayrollItem,
  mapPayslip,
  mapPayrollReport,
} from "./payroll.mapper.js";

const transactionOptions = {
  isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
};

const money = (value) => new Decimal(value ?? 0);

const PAYMENT_STATES_UNSAFE_FOR_RECALCULATION = new Set([
  "PROCESSING", "SUBMITTED", "INITIATED", "UNKNOWN",
  "REQUIRES_VERIFICATION", "REQUIRES_REVIEW",
]);
const PROVIDER_FINAL_FAILURE_STATES = new Set([
  "FAILED", "REJECTED", "NOT_SUBMITTED", "EXPIRED", "REVERSED", "CANCELLED", "CANCELED", "BLOCKED", "ABANDONED",
]);

const assertPayrollHasNoUncertainTransfers = async (tx, companyId, periodId) => {
  const disbursements = await tx.payrollDisbursement.findMany({
    where: { companyId, periodId },
    select: { id: true, status: true, providerTransferId: true, providerStatus: true },
  });
  const uncertain = disbursements.find((row) => {
    const status = String(row.status || "").toUpperCase();
    const providerStatus = String(row.providerStatus || "").toUpperCase();
    if (PAYMENT_STATES_UNSAFE_FOR_RECALCULATION.has(status)) return true;
    if (status === "PAID") return false;
    if (row.providerTransferId && !PROVIDER_FINAL_FAILURE_STATES.has(providerStatus)) return true;
    if (providerStatus && !PROVIDER_FINAL_FAILURE_STATES.has(providerStatus)) return true;
    return false;
  });
  if (uncertain) {
    throw new AppError("Payroll cannot be recalculated while a salary transfer is processing or has an uncertain provider outcome. Reconcile the original provider reference first.", 409, { disbursementId: uncertain.id, status: uncertain.status });
  }
  const [batch, monnifyBatch, paystackBatch] = await Promise.all([
    tx.payrollPayoutBatch.findFirst({
      where: { companyId, periodId, status: { in: ["PROCESSING", "SUBMITTING", "SUBMITTED", "REQUIRES_REVIEW"] } },
      select: { id: true, status: true },
    }),
    tx.companyMonnifyBatch.findFirst({
      where: { companyId, payrollPeriodId: periodId, providerStatus: { in: ["SUBMITTING", "SUBMISSION_UNKNOWN", "PENDING", "PENDING_AUTHORIZATION", "PENDING_BATCH_AUTHORIZATION", "OTP_EMAIL_DISPATCH_FAILED", "AWAITING_PROCESSING", "IN_PROGRESS"] } },
      select: { id: true, batchReference: true, providerStatus: true },
    }),
    tx.companyPaystackBatch.findFirst({
      where: { companyId, payrollPeriodId: periodId, providerStatus: { in: ["SUBMITTING", "SUBMISSION_UNKNOWN", "PENDING_AUTHORIZATION", "AWAITING_VERIFICATION", "PROCESSING", "PENDING", "AWAITING_AUTHORIZATION", "TEST_SUCCESS"] } },
      select: { id: true, batchReference: true, providerStatus: true },
    }),
  ]);
  if (batch) throw new AppError("Payroll cannot be recalculated while its payout batch is processing or requires review. Reconcile the batch before continuing.", 409, { batchId: batch.id, status: batch.status });
  if (monnifyBatch) throw new AppError("Payroll cannot be recalculated while its Monnify batch is awaiting authorization, processing or reconciliation. Resolve the original batch reference first.", 409, { batchId: monnifyBatch.id, batchReference: monnifyBatch.batchReference, status: monnifyBatch.providerStatus });
  if (paystackBatch) throw new AppError("Payroll cannot be recalculated while its Paystack batch is awaiting verification, processing or reconciliation. Resolve the original batch reference first.", 409, { batchId: paystackBatch.id, batchReference: paystackBatch.batchReference, status: paystackBatch.providerStatus });
};

const createPayrollRowsSnapshot = async (tx, companyId, periodId, version) => {
  const rows = await tx.payrollItem.findMany({
    where: { companyId, periodId },
    include: { lines: true, disbursement: { select: { status: true, amount: true, provider: true, externalReference: true, providerTransferId: true, paidAt: true } } },
    orderBy: { employeeId: "asc" },
  });
  return {
    version,
    capturedAt: new Date().toISOString(),
    historicalSnapshot: true,
    items: rows.map((row) => ({
      employeeId: row.employeeId,
      payrollItemId: row.id,
      alreadyPaid: row.disbursement?.status === "PAID",
      paidAmount: row.disbursement?.status === "PAID" ? money(row.disbursement.amount).toFixed(2) : null,
      payment: row.disbursement ? {
        status: row.disbursement.status,
        provider: row.disbursement.provider,
        externalReference: row.disbursement.externalReference,
        providerTransferId: row.disbursement.providerTransferId,
        paidAt: row.disbursement.paidAt?.toISOString?.() ?? null,
      } : null,
      basicSalary: money(row.basicSalary).toFixed(2),
      totalEarnings: money(row.totalEarnings).toFixed(2),
      totalDeductions: money(row.totalDeductions).toFixed(2),
      unpaidDays: money(row.unpaidDays).toFixed(2),
      unpaidDeduction: money(row.unpaidDeduction).toFixed(2),
      grossSalary: money(row.grossSalary).toFixed(2),
      netSalary: money(row.netSalary).toFixed(2),
      status: row.status,
      calculatedAt: row.calculatedAt?.toISOString?.() ?? null,
      lines: row.lines.map((line) => ({ name: line.name, code: line.code, type: line.type, amount: money(line.amount).toFixed(2), taxable: line.taxable, pensionable: line.pensionable })),
      adjustmentDue: "0.00",
    })),
  };
};

const settleAppliedAdjustments = async (tx, companyId, payrollItemId) => {
  const pending = await tx.payrollAdjustment.findMany({
    where: { companyId, appliedPayrollItemId: payrollItemId, status: "OUTSTANDING" },
    select: { id: true, originPeriodId: true },
  });
  if (!pending.length) return;
  await tx.payrollAdjustment.updateMany({
    where: { companyId, id: { in: pending.map((row) => row.id) }, status: "OUTSTANDING" },
    data: { status: "SETTLED" },
  });
  for (const originPeriodId of new Set(pending.map((row) => row.originPeriodId))) {
    const [outstanding, paymentRows] = await Promise.all([
      tx.payrollAdjustment.count({ where: { companyId, originPeriodId, status: "OUTSTANDING" } }),
      tx.payrollDisbursement.findMany({ where: { companyId, periodId: originPeriodId }, select: { status: true } }),
    ]);
    if (outstanding === 0 && paymentRows.length > 0 && paymentRows.every((row) => row.status === "PAID")) {
      await tx.payrollPeriod.update({ where: { id: originPeriodId }, data: { status: "PAID" } });
      await tx.dailyBonus.updateMany({ where: { companyId, payrollPeriodId: originPeriodId, status: "APPROVED" }, data: { status: "PAID" } });
    }
  }
};

const dateOnly = (value) => {
  return startOfDay(new Date(`${value}T00:00:00`));
};

const getCompanyId = (req) => {
  const companyId = req.tenant?.companyId ?? req.user?.companyId;

  if (!companyId) {
    throw new AppError("Company context is required.", 400);
  }

  return companyId;
};

export const createStructure = async (companyId, data) => {
  const { components = [], ...structureData } = data;
  const existing = await prisma.payrollStructure.findFirst({
    where: {
      companyId,
      OR: [{ name: structureData.name }, { code: structureData.code }],
    },
  });

  if (existing) {
    throw new AppError("Payroll structure name or code already exists.", 409);
  }

  // Nested component creation is atomic: a template is never saved half-configured.
  return prisma.payrollStructure.create({
    data: {
      companyId,
      name: structureData.name,
      code: structureData.code,
      description: structureData.description,
      isActive: structureData.isActive ?? true,
      components: components.length
        ? {
            create: components.map((component) => ({
              name: component.name,
              code: component.code,
              type: component.type,
              calculation: component.calculation,
              amount: money(component.amount).toFixed(2),
              percentage:
                component.percentage === undefined || component.percentage === null
                  ? null
                  : money(component.percentage).toFixed(4),
              isTaxable: component.isTaxable,
              isPensionable: component.isPensionable,
              isActive: component.isActive,
            })),
          }
        : undefined,
    },
    include: { components: true },
  });
};
export const listStructures = async (companyId, query) => {
  const where = {
    companyId,

    ...(query.search
      ? {
          OR: [
            {
              name: {
                contains: query.search,
                mode: "insensitive",
              },
            },
            {
              code: {
                contains: query.search,
                mode: "insensitive",
              },
            },
          ],
        }
      : {}),
  };

  const [items, total] = await prisma.$transaction([
    prisma.payrollStructure.findMany({
      where,
      include: {
        components: true,
      },
      orderBy: {
        name: "asc",
      },
      skip: (query.page - 1) * query.limit,
      take: query.limit,
    }),

    prisma.payrollStructure.count({
      where,
    }),
  ]);

  return {
    items,
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      pages: Math.ceil(total / query.limit),
    },
  };
};

export const updateStructure = async (companyId, structureId, data) => {
  const structure = await prisma.payrollStructure.findFirst({
    where: { id: structureId, companyId },
  });
  if (!structure) throw new AppError("Payroll structure not found.", 404);

  const duplicateFields = [];
  if (data.name && data.name !== structure.name) duplicateFields.push({ name: data.name });
  if (data.code && data.code !== structure.code) duplicateFields.push({ code: data.code });
  if (duplicateFields.length) {
    const duplicate = await prisma.payrollStructure.findFirst({
      where: { companyId, id: { not: structureId }, OR: duplicateFields },
      select: { id: true },
    });
    if (duplicate) throw new AppError("Payroll structure name or code already exists.", 409);
  }

  return prisma.payrollStructure.update({
    where: { id: structureId },
    data,
    include: { components: true },
  });
};
export const deactivateStructure = async (companyId, structureId) => {
  const structure = await prisma.payrollStructure.findFirst({
    where: {
      id: structureId,
      companyId,
    },
  });

  if (!structure) {
    throw new AppError("Payroll structure not found.", 404);
  }

  return prisma.payrollStructure.update({
    where: {
      id: structureId,
    },
    data: {
      isActive: false,
    },
  });
};

export const deleteStructurePermanently = async (companyId, structureId) => {
  const structure = await prisma.payrollStructure.findFirst({
    where: { id: structureId, companyId },
    select: { id: true, name: true },
  });
  if (!structure) throw new AppError("Payroll structure not found.", 404);

  const assignmentCount = await prisma.employeeSalary.count({
    where: { companyId, structureId },
  });
  if (assignmentCount > 0) {
    throw new AppError(
      `Cannot permanently delete “${structure.name}” because ${assignmentCount} employee salary assignment(s) reference it. Deactivate the structure instead to preserve salary and payroll history.`,
      409,
    );
  }

  try {
    // Components cascade with the structure; salary-linked structures are protected above
    // and by the database's Restrict foreign key as a second line of defence.
    return await prisma.payrollStructure.delete({ where: { id: structureId } });
  } catch (error) {
    if (error?.code === "P2003" || error?.code === "P2025") {
      throw new AppError("This structure is referenced by financial history and cannot be permanently deleted.", 409);
    }
    throw error;
  }
};

export const addComponent = async (companyId, structureId, data) => {
  const structure = await prisma.payrollStructure.findFirst({
    where: {
      id: structureId,
      companyId,
    },
  });

  if (!structure) {
    throw new AppError("Payroll structure not found.", 404);
  }

  const existing = await prisma.payrollStructureComponent.findFirst({
    where: {
      structureId,
      code: data.code,
    },
  });

  if (existing) {
    throw new AppError("Payroll component code already exists.", 409);
  }

  return prisma.payrollStructureComponent.create({
    data: {
      structureId,
      name: data.name,
      code: data.code,
      type: data.type,
      calculation: data.calculation,
      amount: money(data.amount).toFixed(2),
      percentage:
        (data.percentage === undefined || data.percentage === null)
          ? null
          : money(data.percentage).toFixed(4),
      isTaxable: data.isTaxable,
      isPensionable: data.isPensionable,
      isActive: data.isActive,
    },
  });
};

export const updateComponent = async (companyId, structureId, componentId, data) => {
  const structure = await prisma.payrollStructure.findFirst({
    where: { id: structureId, companyId },
    select: { id: true },
  });
  if (!structure) throw new AppError("Payroll structure not found.", 404);

  const component = await prisma.payrollStructureComponent.findFirst({
    where: { id: componentId, structureId },
  });
  if (!component) throw new AppError("Payroll component not found.", 404);

  if (data.code && data.code !== component.code) {
    const duplicate = await prisma.payrollStructureComponent.findFirst({
      where: { structureId, code: data.code, NOT: { id: componentId } },
      select: { id: true },
    });
    if (duplicate) throw new AppError("Payroll component code already exists in this structure.", 409);
  }

  const update = { ...data };
  if (Object.hasOwn(update, "amount")) update.amount = money(update.amount).toFixed(2);
  if (Object.hasOwn(update, "percentage")) {
    update.percentage = update.percentage === null || update.percentage === undefined
      ? null
      : money(update.percentage).toFixed(4);
  }

  return prisma.payrollStructureComponent.update({
    where: { id: componentId },
    data: update,
  });
};

export const deactivateComponent = async (companyId, structureId, componentId) => {
  const structure = await prisma.payrollStructure.findFirst({
    where: { id: structureId, companyId },
    select: { id: true },
  });
  if (!structure) throw new AppError("Payroll structure not found.", 404);

  const component = await prisma.payrollStructureComponent.findFirst({
    where: { id: componentId, structureId },
    select: { id: true, isActive: true },
  });
  if (!component) throw new AppError("Payroll component not found.", 404);
  if (!component.isActive) return component;

  // Keep the component record for auditability and historical payroll context.
  return prisma.payrollStructureComponent.update({
    where: { id: componentId },
    data: { isActive: false },
  });
};
export const listEmployeeSalaries = async (companyId, query = {}) => {
  const page = Number(query.page ?? 1);
  const limit = Number(query.limit ?? 20);
  const where = {
    companyId,
    ...(query.status ? { status: query.status } : {}),
    ...(query.employeeId ? { employeeId: query.employeeId } : {}),
    ...(query.structureId ? { structureId: query.structureId } : {}),
    ...(query.departmentId ? { employee: { is: { departmentId: query.departmentId } } } : {}),
    ...(query.search ? {
      OR: [
        { employee: { is: { employeeNumber: { contains: query.search, mode: "insensitive" } } } },
        { employee: { is: { firstName: { contains: query.search, mode: "insensitive" } } } },
        { employee: { is: { lastName: { contains: query.search, mode: "insensitive" } } } },
        { structure: { is: { name: { contains: query.search, mode: "insensitive" } } } },
        { structure: { is: { code: { contains: query.search, mode: "insensitive" } } } },
      ],
    } : {}),
  };

  const [rows, total] = await prisma.$transaction([
    prisma.employeeSalary.findMany({
      where,
      include: {
        employee: { include: { department: true, designation: true } },
        structure: { include: { components: true } },
      },
      orderBy: [{ effectiveFrom: "desc" }, { createdAt: "desc" }],
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.employeeSalary.count({ where }),
  ]);

  return {
    items: rows.map(mapEmployeeSalary),
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
  };
};

const intervalOverlaps = (startA, endA, startB, endB) => {
  const aStart = startOfDay(new Date(startA)).getTime();
  const bStart = startOfDay(new Date(startB)).getTime();
  const aEnd = endA ? startOfDay(new Date(endA)).getTime() : Number.POSITIVE_INFINITY;
  const bEnd = endB ? startOfDay(new Date(endB)).getTime() : Number.POSITIVE_INFINITY;
  return aStart <= bEnd && bStart <= aEnd;
};

export const updateSalaryStatus = async (companyId, salaryId, nextStatus) => {
  const salary = await prisma.employeeSalary.findFirst({
    where: { id: salaryId, companyId },
    include: { payrollItems: { select: { id: true } } },
  });
  if (!salary) throw new AppError("Employee salary assignment not found.", 404);
  if (salary.status === nextStatus) return mapEmployeeSalary(salary);

  if (nextStatus === "ACTIVE") {
    const activeSalaries = await prisma.employeeSalary.findMany({
      where: { companyId, employeeId: salary.employeeId, status: "ACTIVE", id: { not: salaryId } },
      select: { id: true, effectiveFrom: true, effectiveTo: true },
    });
    const conflict = activeSalaries.find((item) => intervalOverlaps(
      salary.effectiveFrom, salary.effectiveTo, item.effectiveFrom, item.effectiveTo,
    ));
    if (conflict) {
      throw new AppError("This salary cannot be activated because its effective dates overlap another active salary assignment for the employee.", 409);
    }
  }

  const updated = await prisma.employeeSalary.update({
    where: { id: salaryId },
    data: { status: nextStatus },
    include: { employee: { include: { department: true, designation: true } }, structure: { include: { components: true } } },
  });
  return mapEmployeeSalary(updated);
};

export const assignSalary = async (companyId, data) => {
  const employee = await prisma.employee.findFirst({
    where: {
      id: data.employeeId,
      companyId,
    },
  });

  if (!employee) {
    throw new AppError("Employee not found.", 404);
  }

  const structure = await prisma.payrollStructure.findFirst({
    where: { id: data.structureId, companyId, isActive: true },
    include: { components: true },
  });

  if (!structure) {
    throw new AppError("Payroll structure not found.", 404);
  }

  const componentsByCode = new Map((structure.components ?? []).map((component) => [component.code, component]));
  for (const [code, override] of Object.entries(data.componentOverrides ?? {})) {
    const component = componentsByCode.get(code);
    if (!component) throw new AppError(`Component override “${code}” does not belong to the selected payroll structure.`, 400);
    if (override.amount !== undefined && component.calculation !== "FIXED") {
      throw new AppError(`Component “${component.name}” does not use a fixed amount and cannot have an amount override.`, 400);
    }
    if (override.percentage !== undefined && !["PERCENTAGE_OF_BASIC", "PERCENTAGE_OF_GROSS"].includes(component.calculation)) {
      throw new AppError(`Component “${component.name}” does not use a percentage calculation and cannot have a percentage override.`, 400);
    }
  }

  return prisma.$transaction(async (tx) => {
    const effectiveFrom = dateOnly(data.effectiveFrom);
    const effectiveTo = data.effectiveTo ? dateOnly(data.effectiveTo) : null;
    const existingActive = await tx.employeeSalary.findMany({
      where: { companyId, employeeId: data.employeeId, status: "ACTIVE" },
      select: { id: true, effectiveFrom: true, effectiveTo: true },
    });
    for (const existing of existingActive) {
      if (!intervalOverlaps(effectiveFrom, effectiveTo, existing.effectiveFrom, existing.effectiveTo)) continue;
      const existingStart = startOfDay(new Date(existing.effectiveFrom)).getTime();
      const newStart = effectiveFrom.getTime();
      if (existingStart > newStart) {
        throw new AppError("A future active salary assignment overlaps this effective period. Review the scheduled assignment first.", 409);
      }
      if (existingStart < newStart) {
        await tx.employeeSalary.update({
          where: { id: existing.id },
          data: { status: "INACTIVE", effectiveTo: addDays(effectiveFrom, -1) },
        });
      } else {
        await tx.employeeSalary.update({ where: { id: existing.id }, data: { status: "INACTIVE" } });
      }
    }

    return tx.employeeSalary.create({
      data: {
        companyId,
        employeeId: data.employeeId,
        structureId: data.structureId,
        basicSalary: money(data.basicSalary).toFixed(2),
        componentOverrides: data.componentOverrides ?? {},
        effectiveFrom,
        effectiveTo,
      },
      include: {
        employee: { include: { department: true, designation: true } },
        structure: { include: { components: true } },
      },
    });
  }, transactionOptions);
};

export const createPeriod = async (companyId, data) => {
  const startDate = dateOnly(data.startDate);
  const endDate = dateOnly(data.endDate);

  const existing = await prisma.payrollPeriod.findFirst({
    where: {
      companyId,
      deletedAt: null,
      OR: [
        { startDate, endDate },
        { name: data.name.trim() },
      ],
    },
    select: { id: true, name: true, startDate: true, endDate: true },
  });

  if (existing) {
    const sameDateRange = existing.startDate.getTime() === startDate.getTime() && existing.endDate.getTime() === endDate.getTime();
    throw new AppError(
      sameDateRange ? "A payroll period with these dates already exists." : "A payroll period with this name already exists.",
      409
    );
  }

  return prisma.payrollPeriod.create({
    data: {
      companyId,
      name: data.name,
      startDate,
      endDate,
      payDate: data.payDate ? dateOnly(data.payDate) : null,
    },
  });
};

export const updatePeriod = async (companyId, periodId, data, actorId = null) => {
  const startDate = dateOnly(data.startDate);
  const endDate = dateOnly(data.endDate);
  if (endDate < startDate) throw new AppError("End date cannot be before start date.", 400);
  const requestedPayDate = data.payDate ? dateOnly(data.payDate) : null;

  return prisma.$transaction(async (tx) => {
    const period = await tx.payrollPeriod.findFirst({ where: { id: periodId, companyId, deletedAt: null } });
    if (!period) throw new AppError("Payroll period not found.", 404);
    if (["PROCESSING", "CANCELLED"].includes(period.status)) {
      throw new AppError("This payroll period cannot be edited while processing or after cancellation.", 409);
    }

    const [itemCount, disbursementCount, batchCount] = await Promise.all([
      tx.payrollItem.count({ where: { companyId, periodId } }),
      tx.payrollDisbursement.count({ where: { companyId, periodId } }),
      tx.payrollPayoutBatch.count({ where: { companyId, periodId } }),
    ]);
    const hasFinancialRecords = itemCount > 0 || disbursementCount > 0 || batchCount > 0;
    const dateRangeChanged = startDate.getTime() !== period.startDate.getTime() || endDate.getTime() !== period.endDate.getTime();
    const payDateChanged = (requestedPayDate?.getTime() ?? null) !== (period.payDate?.getTime() ?? null);

    if (hasFinancialRecords && dateRangeChanged) {
      throw new AppError("This period already has payroll or payment records. Its date range is locked to protect financial history.", 409);
    }
    if ((disbursementCount || batchCount) && payDateChanged) {
      throw new AppError("This period has payment records. Its planned pay date is locked; you can still correct the period name.", 409);
    }

    const duplicateConditions = [];
    if (data.name.trim() !== period.name) duplicateConditions.push({ name: data.name.trim() });
    if (!hasFinancialRecords && dateRangeChanged) duplicateConditions.push({ startDate, endDate });
    if (duplicateConditions.length) {
      const duplicate = await tx.payrollPeriod.findFirst({
        where: { companyId, deletedAt: null, id: { not: periodId }, OR: duplicateConditions },
        select: { id: true, name: true },
      });
      if (duplicate) throw new AppError("Another payroll period already uses this name or date range.", 409);
    }

    const updated = await tx.payrollPeriod.update({
      where: { id: periodId },
      data: {
        name: data.name.trim(),
        startDate: hasFinancialRecords ? period.startDate : startDate,
        endDate: hasFinancialRecords ? period.endDate : endDate,
        payDate: disbursementCount || batchCount ? period.payDate : requestedPayDate,
      },
    });
    await writeAudit(tx, { companyId, actorUserId: actorId, action: "UPDATE", module: "payroll", resource: "payroll_period", resourceId: periodId, metadata: { event: "PERIOD_DETAILS_UPDATED", previousName: period.name, name: updated.name, startDate: updated.startDate, endDate: updated.endDate, payDate: updated.payDate, hadFinancialRecords: hasFinancialRecords } });
    return updated;
  }, transactionOptions);
};

export const setPeriodActive = async (companyId, periodId, isActive, actorId = null) => prisma.$transaction(async (tx) => {
  const period = await tx.payrollPeriod.findFirst({ where: { id: periodId, companyId, deletedAt: null } });
  if (!period) throw new AppError("Payroll period not found.", 404);
  if (period.isActive === isActive) return period;
  if (period.status === "PROCESSING") throw new AppError("A payroll period cannot be deactivated while processing is in progress.", 409);

  const [pendingDisbursementCount, activeBatch] = await Promise.all([
    tx.payrollDisbursement.count({ where: { companyId, periodId, status: { in: ["PENDING", "PROCESSING"] } } }),
    tx.payrollPayoutBatch.findFirst({ where: { companyId, periodId, status: { in: ["PROCESSING", "SUBMITTING", "SUBMITTED"] } }, select: { id: true, status: true } }),
  ]);
  if (!isActive && (pendingDisbursementCount || activeBatch)) {
    throw new AppError("This period has transfers still processing. Verify their status before deactivating the period.", 409);
  }

  const updated = await tx.payrollPeriod.update({ where: { id: periodId }, data: { isActive } });
  await writeAudit(tx, { companyId, actorUserId: actorId, action: "UPDATE", module: "payroll", resource: "payroll_period", resourceId: periodId, metadata: { event: isActive ? "PERIOD_ACTIVATED" : "PERIOD_DEACTIVATED", previousIsActive: period.isActive, isActive, status: period.status } });
  return updated;
}, transactionOptions);

export const deletePeriod = async (companyId, periodId, actorId = null, options = {}) => prisma.$transaction(async (tx) => {
  const period = await tx.payrollPeriod.findFirst({ where: { id: periodId, companyId, deletedAt: null } });
  if (!period) throw new AppError("Payroll period not found.", 404);

  const canArchiveFinancialHistory = options?.canArchiveFinancialHistory === true;
  const [itemCount, disbursementCount, batchCount, inFlightDisbursementCount, inFlightBatchCount, paidDisbursementCount, paidPayrollItemCount, inFlightMonnifyBatchCount, inFlightPaystackBatchCount] = await Promise.all([
    tx.payrollItem.count({ where: { companyId, periodId } }),
    tx.payrollDisbursement.count({ where: { companyId, periodId } }),
    tx.payrollPayoutBatch.count({ where: { companyId, periodId } }),
    tx.payrollDisbursement.count({
      where: { companyId, periodId, status: { in: ["PENDING", "PROCESSING", "SUBMITTED", "INITIATED", "UNKNOWN", "REQUIRES_VERIFICATION", "REQUIRES_REVIEW", "FAILED"] } },
    }),
    tx.payrollPayoutBatch.count({
      where: { companyId, periodId, status: { in: ["PREPARED", "APPROVED", "PROCESSING", "SUBMITTING", "SUBMITTED", "REQUIRES_REVIEW", "PARTIAL", "FAILED"] } },
    }),
    tx.payrollDisbursement.count({ where: { companyId, periodId, status: "PAID" } }),
    tx.payrollItem.count({ where: { companyId, periodId, status: "PAID" } }),
    tx.companyMonnifyBatch.count({ where: { companyId, payrollPeriodId: periodId, providerStatus: { in: ["SUBMITTING", "SUBMISSION_UNKNOWN", "PENDING", "PENDING_AUTHORIZATION", "PENDING_BATCH_AUTHORIZATION", "OTP_EMAIL_DISPATCH_FAILED", "AWAITING_PROCESSING", "IN_PROGRESS"] } } }),
    tx.companyPaystackBatch.count({ where: { companyId, payrollPeriodId: periodId, providerStatus: { in: ["SUBMITTING", "SUBMISSION_UNKNOWN", "PENDING_AUTHORIZATION", "AWAITING_VERIFICATION", "PROCESSING", "PENDING", "AWAITING_AUTHORIZATION", "TEST_SUCCESS"] } } }),
  ]);

  if (paidDisbursementCount > 0 || paidPayrollItemCount > 0 || period.status === "PAID" || period.status === "PARTIALLY_PAID") {
    throw new AppError("This payroll contains at least one recorded paid employee. It cannot be deleted or archived. Keep the original payroll and use a controlled recalculation with outstanding adjustments instead.", 409, { paidDisbursementCount, paidPayrollItemCount });
  }

  if (inFlightDisbursementCount || inFlightBatchCount || inFlightMonnifyBatchCount || inFlightPaystackBatchCount || period.status === "PROCESSING") {
    throw new AppError("This payroll period has pending, uncertain, or retryable payments/provider batches. Reconcile the original transfers before archiving the period.", 409, { inFlightDisbursementCount, inFlightBatchCount, inFlightMonnifyBatchCount, inFlightPaystackBatchCount });
  }

  const hasFinancialRecords = itemCount > 0 || disbursementCount > 0 || batchCount > 0;
  if (!canArchiveFinancialHistory) {
    if (!["DRAFT", "CALCULATED"].includes(period.status)) {
      throw new AppError("Only draft or unprocessed calculated payroll periods can be deleted by this role. A company administrator is required to remove a historical period.", 403, "ADMIN_REQUIRED");
    }
    if (hasFinancialRecords) {
      throw new AppError("This payroll period has payroll or payment records. A company administrator is required to archive it while preserving the financial history.", 403, "ADMIN_REQUIRED");
    }
  }

  const metadata = {
    name: period.name, startDate: period.startDate, endDate: period.endDate, payDate: period.payDate,
    previousStatus: period.status, employeePayrollItemCount: itemCount, disbursementCount, payoutBatchCount: batchCount,
    softDeleted: hasFinancialRecords, financialHistoryPreserved: hasFinancialRecords,
  };

  if (hasFinancialRecords) {
    // Company-admin deletion removes the period from the active payroll list but keeps
    // linked payroll, disbursement, provider-attempt, wallet-reference, and audit records.
    await tx.payrollPeriod.update({ where: { id: periodId }, data: { deletedAt: new Date(), isActive: false } });
    await writeAudit(tx, { companyId, actorUserId: actorId, action: "DELETE", module: "payroll", resource: "payroll_period", resourceId: periodId, metadata });
    return { id: periodId, deleted: true, archived: true, financialHistoryPreserved: true };
  }

  await writeAudit(tx, { companyId, actorUserId: actorId, action: "DELETE", module: "payroll", resource: "payroll_period", resourceId: periodId, metadata });
  await tx.payrollPeriod.delete({ where: { id: periodId } });
  return { id: periodId, deleted: true, archived: false, financialHistoryPreserved: false };
}, transactionOptions);

export const listPeriods = async (companyId, query) => {
  const where = {
    companyId,
    deletedAt: null,

    ...(query.status
      ? {
          status: query.status,
        }
      : {}),

    ...(query.search
      ? {
          name: {
            contains: query.search,
            mode: "insensitive",
          },
        }
      : {}),
  };

  const [items, total] = await prisma.$transaction([
    prisma.payrollPeriod.findMany({
      where,
      include: {
        _count: {
          select: {
            items: true,
          },
        },
      },
      orderBy: {
        startDate: "desc",
      },
      skip: (query.page - 1) * query.limit,
      take: query.limit,
    }),

    prisma.payrollPeriod.count({
      where,
    }),
  ]);

  return {
    items,
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      pages: Math.ceil(total / query.limit),
    },
  };
};

const getSalaryForPeriod = async (tx, companyId, employeeId, periodEnd) => {
  return tx.employeeSalary.findFirst({
    where: {
      companyId,
      employeeId,
      status: "ACTIVE",

      effectiveFrom: {
        lte: periodEnd,
      },

      OR: [
        {
          effectiveTo: null,
        },
        {
          effectiveTo: {
            gte: periodEnd,
          },
        },
      ],
    },

    orderBy: {
      effectiveFrom: "desc",
    },

    include: {
      structure: {
        include: {
          components: {
            where: {
              isActive: true,
            },
          },
        },
      },
    },
  });
};

const calculateComponent = ({ component, basicSalary, grossSalary }) => {
  switch (component.calculation) {
    case "FIXED":
      return money(component.amount);

    case "PERCENTAGE_OF_BASIC":
      return basicSalary.mul(money(component.percentage)).div(100);

    case "PERCENTAGE_OF_GROSS":
      return grossSalary.mul(money(component.percentage)).div(100);

    case "ATTENDANCE_DEDUCTION":
      return new Decimal(0);

    default:
      return new Decimal(0);
  }
};

const getAttendanceAbsenceDays = async (
  tx,
  companyId,
  employeeId,
  startDate,
  endDate
) => {
  /*
   * This intentionally reads Stage 10 attendance rather than creating
   * another attendance implementation.
   *
   * Approved leave must already be represented by Stage 11's leave-aware
   * attendance generation and therefore must not become an unpaid absence.
   */

  const records = await tx.attendance.findMany({
    where: {
      companyId,
      employeeId,
      attendanceDate: {
        gte: startDate,
        lte: endDate,
      },
    },
    select: {
      attendanceDate: true,
      status: true,
    },
  });

  return records.filter((record) => record.status === "ABSENT").length;
};

const calculateUnpaidDeduction = ({
  grossSalary,
  unpaidDays,
  periodStart,
  periodEnd,
}) => {
  const calendarDays = differenceInCalendarDays(periodEnd, periodStart) + 1;

  if (calendarDays <= 0 || unpaidDays <= 0) {
    return new Decimal(0);
  }

  return grossSalary.div(calendarDays).mul(unpaidDays);
};

export const calculatePayroll = async (companyId, periodId, actorId) => {
  return prisma.$transaction(async (tx) => {
    const period = await tx.payrollPeriod.findFirst({
      where: {
        id: periodId,
        companyId,
        deletedAt: null,
      },
    });

    if (!period) {
      throw new AppError("Payroll period not found.", 404);
    }
    if (period.isActive === false) throw new AppError("Activate this payroll period before calculating payroll.", 409);

    if (["APPROVED", "FINALIZED", "PARTIALLY_PAID", "PAID"].includes(period.status) && !period.recalculationPending) {
      throw new AppError("Reopen this payroll with a documented correction reason before recalculating an approved, finalized or paid period.", 409);
    }

    await assertPayrollHasNoUncertainTransfers(tx, companyId, periodId);
    const existingItemCount = await tx.payrollItem.count({ where: { companyId, periodId } });
    if (existingItemCount > 0 && !period.recalculationPending) {
      const priorVersion = await tx.payrollCalculationVersion.findUnique({ where: { periodId_version: { periodId, version: Number(period.currentCalculationVersion || 1) } } });
      if (priorVersion && !priorVersion.snapshot) {
        const preservedSnapshot = await createPayrollRowsSnapshot(tx, companyId, periodId, priorVersion.version);
        await tx.payrollCalculationVersion.update({ where: { id: priorVersion.id }, data: { snapshot: preservedSnapshot } });
      }
    }
    const versionNumber = period.recalculationPending
      ? Number(period.currentCalculationVersion || 1)
      : (existingItemCount > 0 ? Number(period.currentCalculationVersion || 1) + 1 : Number(period.currentCalculationVersion || 1));

    await tx.payrollPeriod.update({
      where: {
        id: period.id,
      },
      data: {
        status: "PROCESSING",
      },
    });

    const previouslyIncludedEmployees = await tx.payrollItem.findMany({
      where: { companyId, periodId }, select: { employeeId: true },
    });
    const payrollEmployeeIds = [...new Set(previouslyIncludedEmployees.map((row) => row.employeeId))];
    const employees = await tx.employee.findMany({
      where: { companyId, OR: [{ employmentStatus: "ACTIVE" }, ...(payrollEmployeeIds.length ? [{ id: { in: payrollEmployeeIds } }] : [])] },
      select: { id: true },
    });

    // Approved manual bonuses are attached to this payroll period once.
    // Attendance-rate bonuses use approved attendance only; manual entries
    // override the automatic rate for the same employee/date.
    const dailyBonusSettings = await tx.dailyBonusSetting.findUnique({ where: { companyId } });
    const dailyBonusRows = await tx.dailyBonus.findMany({
      where: {
        companyId,
        bonusDate: { gte: period.startDate, lte: period.endDate },
        status: { in: ["PENDING", "APPROVED", "PAID"] },
        OR: [{ payrollPeriodId: null }, { payrollPeriodId: period.id }],
      },
      select: { id: true, employeeId: true, bonusDate: true, amount: true, status: true, catalogName: true, isTaxable: true, isPensionable: true },
    });
    if (dailyBonusRows.some((bonus) => bonus.status === "PENDING")) {
      throw new AppError("Review or reject all pending Daily Bonus entries in this payroll period before calculating salary. Pending bonuses are never silently skipped.", 409);
    }
    const approvedManualBonusesByEmployee = new Map();
    const existingBonusDatesByEmployee = new Map();
    for (const bonus of dailyBonusRows) {
      const dayKey = bonus.bonusDate.toISOString().slice(0, 10);
      if (!existingBonusDatesByEmployee.has(bonus.employeeId)) existingBonusDatesByEmployee.set(bonus.employeeId, new Set());
      existingBonusDatesByEmployee.get(bonus.employeeId).add(dayKey);
      if (["APPROVED", "PAID"].includes(bonus.status)) {
        if (!approvedManualBonusesByEmployee.has(bonus.employeeId)) approvedManualBonusesByEmployee.set(bonus.employeeId, []);
        approvedManualBonusesByEmployee.get(bonus.employeeId).push(bonus);
      }
    }
    const attendanceBonusUnitsByEmployee = new Map();
    if (dailyBonusSettings?.enabled && dailyBonusSettings.mode === "ATTENDANCE_RATE" && money(dailyBonusSettings.dailyRate).greaterThan(0) && employees.length) {
      const qualifyingAttendance = await tx.attendance.findMany({
        where: {
          companyId,
          employeeId: { in: employees.map((item) => item.id) },
          attendanceDate: { gte: period.startDate, lte: period.endDate },
          status: { in: ["PRESENT", "LATE", "HALF_DAY"] },
          approvalStatus: "APPROVED",
        },
        select: { employeeId: true, attendanceDate: true, status: true },
      });
      for (const record of qualifyingAttendance) {
        const dayKey = record.attendanceDate.toISOString().slice(0, 10);
        if (existingBonusDatesByEmployee.get(record.employeeId)?.has(dayKey)) continue;
        if (!attendanceBonusUnitsByEmployee.has(record.employeeId)) attendanceBonusUnitsByEmployee.set(record.employeeId, new Map());
        attendanceBonusUnitsByEmployee.get(record.employeeId).set(dayKey, record.status === "HALF_DAY" ? new Decimal("0.5") : new Decimal("1"));
      }
    }
    const activeEmployeeIds = new Set(employees.map((item) => item.id));
    const bonusEmployeeWithoutPayrollEligibility = [...approvedManualBonusesByEmployee.keys()].find((id) => !activeEmployeeIds.has(id));
    if (bonusEmployeeWithoutPayrollEligibility) {
      throw new AppError(`Cannot calculate payroll: employee ${bonusEmployeeWithoutPayrollEligibility} has an approved daily bonus but is not in the active employee payroll population. Review the employee status before proceeding.`, 409);
    }
    const deductionRows = await tx.salaryDeduction.findMany({ where: { companyId, deductionDate: { gte: period.startDate, lte: period.endDate }, status: { in: ["PENDING", "APPROVED", "APPLIED"] }, OR: [{ payrollPeriodId: null }, { payrollPeriodId: period.id }] }, select: { id: true, employeeId: true, amount: true, reason: true, category: true, status: true } });
    if (deductionRows.some((row) => row.status === "PENDING")) throw new AppError("Review or reject all pending Salary Deduction entries for this payroll period before calculating salary. Pending deductions are never silently applied.", 409);
    const approvedDeductionsByEmployee = new Map();
    for (const deduction of deductionRows) { if (!approvedDeductionsByEmployee.has(deduction.employeeId)) approvedDeductionsByEmployee.set(deduction.employeeId, []); approvedDeductionsByEmployee.get(deduction.employeeId).push(deduction); }
    const appliedSalaryDeductionIds = [];
    const appliedManualBonusIds = [];
    const calculationSnapshot = [];

    for (const employee of employees) {
      const salary = await getSalaryForPeriod(
        tx,
        companyId,
        employee.id,
        period.endDate
      );

      if (!salary) {
        if ((approvedManualBonusesByEmployee.get(employee.id) ?? []).length || (attendanceBonusUnitsByEmployee.get(employee.id)?.size ?? 0) > 0 || (approvedDeductionsByEmployee.get(employee.id) ?? []).length > 0) {
          throw new AppError(`Cannot calculate payroll: ${employee.id} has an approved bonus or salary deduction but no active salary assignment for this period. Assign a salary or correct the record before recalculating.`, 409);
        }
        continue;
      }

      const previous = await tx.payrollItem.findUnique({
        where: {
          periodId_employeeId: {
            periodId,
            employeeId: employee.id,
          },
        },
      });
      const previousDisbursement = previous
        ? await tx.payrollDisbursement.findUnique({ where: { payrollItemId: previous.id } })
        : null;
      const isAlreadyPaid = previousDisbursement?.status === "PAID";
      if (previous?.status === "PAID" && !isAlreadyPaid) {
        throw new AppError(`Employee ${employee.id} has a payroll item marked PAID but no matching confirmed paid disbursement. Reconcile the original payment record before recalculating.`, 409, { employeeId: employee.id, payrollItemId: previous.id, disbursementStatus: previousDisbursement?.status ?? null });
      }

      const basicSalary = money(salary.basicSalary);

      let totalEarnings = new Decimal(0);

      const earningLines = [];

      for (const baseComponent of salary.structure.components) {
        const override = salary.componentOverrides?.[baseComponent.code] ?? {};
        if (override.isActive === false) continue;
        const component = {
          ...baseComponent,
          amount: override.amount ?? baseComponent.amount,
          percentage: override.percentage ?? baseComponent.percentage,
        };
        if (component.type !== "EARNING") continue;

        const amount = calculateComponent({
          component,
          basicSalary,
          grossSalary: basicSalary.plus(totalEarnings),
        });

        totalEarnings = totalEarnings.plus(amount);

        earningLines.push({
          name: component.name,
          code: component.code,
          type: "EARNING",
          amount: amount.toFixed(2),
          taxable: component.isTaxable,
          pensionable: component.isPensionable,
        });
      }

      const regularGrossBeforeDailyBonus = basicSalary.plus(totalEarnings);
      const employeeManualBonuses = approvedManualBonusesByEmployee.get(employee.id) ?? [];
      const manualBonusGroups = new Map();
      for (const bonus of employeeManualBonuses) {
        const taxable = bonus.isTaxable ?? dailyBonusSettings?.isTaxable ?? true;
        const pensionable = bonus.isPensionable ?? dailyBonusSettings?.isPensionable ?? false;
        const key = `${taxable}:${pensionable}`;
        if (!manualBonusGroups.has(key)) manualBonusGroups.set(key, { amount: new Decimal(0), count: 0, taxable, pensionable });
        const group = manualBonusGroups.get(key);
        group.amount = group.amount.plus(bonus.amount); group.count += 1;
      }
      for (const group of manualBonusGroups.values()) {
        totalEarnings = totalEarnings.plus(group.amount);
        earningLines.push({ name: `Daily Bonus (${group.count} approved entr${group.count === 1 ? "y" : "ies"})`, code: "DAILY_BONUS_MANUAL", type: "EARNING", amount: group.amount.toFixed(2), taxable: group.taxable, pensionable: group.pensionable });
      }
      if (employeeManualBonuses.length) appliedManualBonusIds.push(...employeeManualBonuses.map((bonus) => bonus.id));

      const attendanceBonusUnits = [...(attendanceBonusUnitsByEmployee.get(employee.id)?.values() ?? [])]
        .reduce((total, units) => total.plus(units), new Decimal(0));
      if (attendanceBonusUnits.greaterThan(0) && dailyBonusSettings) {
        const attendanceBonusAmount = money(dailyBonusSettings.dailyRate).mul(attendanceBonusUnits);
        totalEarnings = totalEarnings.plus(attendanceBonusAmount);
        earningLines.push({
          name: `Attendance Daily Bonus (${attendanceBonusUnits.toString()} approved attendance units)`,
          code: "DAILY_BONUS_ATTENDANCE",
          type: "EARNING",
          amount: attendanceBonusAmount.toFixed(2),
          taxable: dailyBonusSettings.isTaxable,
          pensionable: dailyBonusSettings.isPensionable,
        });
      }

      // A previously paid employee must not have an older outstanding adjustment
      // silently marked settled by this historical-period recalculation. Carry those
      // prior adjustments into a later unpaid payroll instead.
      const priorAdjustments = isAlreadyPaid ? [] : await tx.payrollAdjustment.findMany({
        where: {
          companyId, employeeId: employee.id, status: "OUTSTANDING",
          originPeriodId: { not: period.id },
          OR: [{ appliedPeriodId: null }, { appliedPeriodId: period.id }],
        },
        orderBy: { createdAt: "asc" },
      });
      const positivePriorAdjustments = priorAdjustments.filter((row) => row.adjustmentType === "EARNING");
      const negativePriorAdjustments = priorAdjustments.filter((row) => row.adjustmentType === "DEDUCTION");
      for (const adjustment of positivePriorAdjustments) {
        const amount = money(adjustment.amount).abs();
        totalEarnings = totalEarnings.plus(amount);
        earningLines.push({ name: `Prior payroll correction (${adjustment.originPeriodId.slice(0, 8)})`, code: "PRIOR_PAYROLL_ADJUSTMENT", type: "EARNING", amount: amount.toFixed(2), taxable: true, pensionable: false });
      }

      const grossSalary = basicSalary.plus(totalEarnings);

      let totalDeductions = new Decimal(0);

      const deductionLines = [];

      const unpaidDays = await getAttendanceAbsenceDays(
        tx,
        companyId,
        employee.id,
        period.startDate,
        period.endDate
      );

      for (const baseComponent of salary.structure.components) {
        const override = salary.componentOverrides?.[baseComponent.code] ?? {};
        if (override.isActive === false) continue;
        const component = {
          ...baseComponent,
          amount: override.amount ?? baseComponent.amount,
          percentage: override.percentage ?? baseComponent.percentage,
        };
        if (component.type !== "DEDUCTION") continue;

        let amount = calculateComponent({
          component,
          basicSalary,
          grossSalary,
        });

        if (component.calculation === "ATTENDANCE_DEDUCTION") {
          amount = calculateUnpaidDeduction({
            // Do not apply unpaid-calendar-day deduction to a bonus already earned for a specific day.
            grossSalary: regularGrossBeforeDailyBonus,
            unpaidDays,
            periodStart: period.startDate,
            periodEnd: period.endDate,
          });
        }

        totalDeductions = totalDeductions.plus(amount);

        deductionLines.push({
          name: component.name,
          code: component.code,
          type: "DEDUCTION",
          amount: amount.toFixed(2),
          taxable: component.isTaxable,
          pensionable: component.isPensionable,
        });
      }

      for (const adjustment of negativePriorAdjustments) {
        const amount = money(adjustment.amount).abs();
        totalDeductions = totalDeductions.plus(amount);
        deductionLines.push({ name: `Prior payroll recovery (${adjustment.originPeriodId.slice(0, 8)})`, code: "PRIOR_PAYROLL_ADJUSTMENT", type: "DEDUCTION", amount: amount.toFixed(2), taxable: false, pensionable: false });
      }

      const employeeSalaryDeductions = approvedDeductionsByEmployee.get(employee.id) ?? [];
      for (const deduction of employeeSalaryDeductions) {
        const amount = money(deduction.amount).abs();
        totalDeductions = totalDeductions.plus(amount);
        deductionLines.push({ name: `Authorized salary deduction: ${deduction.reason}`, code: "EMPLOYEE_SALARY_DEDUCTION", type: "DEDUCTION", amount: amount.toFixed(2), taxable: false, pensionable: false });
        appliedSalaryDeductionIds.push(deduction.id);
      }

      const unpaidDeduction = deductionLines
        .filter((line) => line.code === "UNPAID_ATTENDANCE")
        .reduce((total, line) => total.plus(line.amount), new Decimal(0));

      const netSalary = grossSalary.minus(totalDeductions);
      if (netSalary.isNegative()) throw new AppError(`Payroll adjustment deductions exceed ${employee.id}'s available net salary. Review the outstanding recovery before finalizing.`, 409);

      const itemData = {
        companyId, periodId, employeeId: employee.id, salaryId: salary.id,
        basicSalary: basicSalary.toFixed(2), totalEarnings: totalEarnings.toFixed(2),
        totalDeductions: totalDeductions.toFixed(2), unpaidDays: money(unpaidDays).toFixed(2),
        unpaidDeduction: unpaidDeduction.toFixed(2), grossSalary: grossSalary.toFixed(2),
        netSalary: netSalary.toFixed(2), status: "CALCULATED", approvedAt: null, calculatedAt: new Date(),
      };
      const allLines = [...earningLines, ...deductionLines];
      let persistedItem = previous;

      if (isAlreadyPaid) {
        // The payment-linked payroll row is immutable. Only the new calculation snapshot and a signed adjustment change.
        const paidRows = await tx.payrollDisbursement.findMany({ where: { companyId, periodId, employeeId: employee.id, status: "PAID" }, select: { amount: true } });
        const alreadyPaid = paidRows.reduce((sum, row) => sum.plus(row.amount), new Decimal(0));
        const delta = netSalary.minus(alreadyPaid).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
        await tx.payrollAdjustment.updateMany({
          where: { companyId, employeeId: employee.id, originPeriodId: period.id, status: { in: ["OUTSTANDING", "PENDING_APPROVAL"] }, appliedPeriodId: null },
          data: { status: "SUPERSEDED" },
        });
        if (!delta.isZero()) {
          await tx.payrollAdjustment.create({
            data: { companyId, employeeId: employee.id, originPeriodId: period.id, sourceVersion: versionNumber, amount: delta.abs().toFixed(2), adjustmentType: delta.greaterThan(0) ? "EARNING" : "DEDUCTION", status: delta.lessThan(0) ? "PENDING_APPROVAL" : "OUTSTANDING", reason: delta.lessThan(0) ? "Negative difference from a revised payroll calculation. Requires payroll approver authorization before deduction from a future payroll." : "Additional amount owed from a revised payroll calculation; carry forward to a later payroll.", createdBy: actorId },
          });
        }
      } else {
        if (previousDisbursement && PAYMENT_STATES_UNSAFE_FOR_RECALCULATION.has(String(previousDisbursement.status || "").toUpperCase())) {
          throw new AppError(`Cannot update ${employee.id}'s payroll amount while its transfer is ${previousDisbursement.status}. Reconcile the original transfer first.`, 409);
        }
        if (previous) {
          await tx.payrollItemLine.deleteMany({ where: { payrollItemId: previous.id } });
          persistedItem = await tx.payrollItem.update({
            where: { id: previous.id },
            data: { ...itemData, lines: { create: allLines } },
          });
        } else {
          persistedItem = await tx.payrollItem.create({ data: { ...itemData, lines: { create: allLines } } });
        }
        if (previousDisbursement && ["PENDING", "FAILED"].includes(previousDisbursement.status)) {
          await tx.payrollDisbursement.update({ where: { id: previousDisbursement.id }, data: { amount: netSalary.toFixed(2), updatedBy: actorId } });
        }
      }

      for (const adjustment of priorAdjustments) {
        await tx.payrollAdjustment.update({ where: { id: adjustment.id }, data: { appliedPeriodId: period.id, appliedPayrollItemId: persistedItem.id, ...(isAlreadyPaid ? { status: "SETTLED" } : {}) } });
      }
      calculationSnapshot.push({
        employeeId: employee.id, payrollItemId: persistedItem.id, alreadyPaid: isAlreadyPaid,
        paidAmount: isAlreadyPaid ? String(previousDisbursement.amount) : null,
        payment: previousDisbursement ? {
          status: previousDisbursement.status,
          provider: previousDisbursement.provider,
          externalReference: previousDisbursement.externalReference,
          providerTransferId: previousDisbursement.providerTransferId,
          paidAt: previousDisbursement.paidAt?.toISOString?.() ?? null,
        } : null,
        basicSalary: basicSalary.toFixed(2), totalEarnings: totalEarnings.toFixed(2),
        totalDeductions: totalDeductions.toFixed(2), unpaidDays: money(unpaidDays).toFixed(2),
        unpaidDeduction: unpaidDeduction.toFixed(2), grossSalary: grossSalary.toFixed(2),
        netSalary: netSalary.toFixed(2), lines: allLines.map((line) => ({ ...line, amount: String(line.amount) })),
        adjustmentDue: isAlreadyPaid ? netSalary.minus(money(previousDisbursement.amount)).toFixed(2) : "0.00",
      });
    }

    if (appliedSalaryDeductionIds.length) {
      await tx.salaryDeduction.updateMany({ where: { companyId, id: { in: appliedSalaryDeductionIds }, status: "APPROVED", OR: [{ payrollPeriodId: null }, { payrollPeriodId: period.id }] }, data: { status: "APPLIED", payrollPeriodId: period.id, appliedAt: new Date() } });
    }

    if (appliedManualBonusIds.length) {
      await tx.dailyBonus.updateMany({
        where: { companyId, id: { in: appliedManualBonusIds }, status: "APPROVED", OR: [{ payrollPeriodId: null }, { payrollPeriodId: period.id }] },
        data: { payrollPeriodId: period.id },
      });
    }

    const snapshot = {
      version: versionNumber,
      calculatedAt: new Date().toISOString(),
      items: calculationSnapshot,
    };
    await tx.payrollCalculationVersion.upsert({
      where: { periodId_version: { periodId: period.id, version: versionNumber } },
      create: { companyId, periodId: period.id, version: versionNumber, reason: period.recalculationPending ? "Controlled payroll recalculation" : (existingItemCount ? "Payroll recalculated before finalization" : "Initial payroll calculation"), snapshot, createdBy: actorId },
      update: { snapshot, createdBy: actorId },
    });
    return tx.payrollPeriod.update({
      where: { id: period.id },
      data: { status: "CALCULATED", currentCalculationVersion: versionNumber, recalculationPending: false },
      include: { items: { include: { employee: true, lines: true, disbursement: true } } },
    });
  }, transactionOptions);
};

export const approvePayroll = async (companyId, periodId, actorId) => {
  return prisma.$transaction(async (tx) => {
    const period = await tx.payrollPeriod.findFirst({
      where: {
        id: periodId,
        companyId,
        deletedAt: null,
      },
    });

    if (!period) {
      throw new AppError("Payroll period not found.", 404);
    }
    if (period.isActive === false) throw new AppError("Activate this payroll period before approving payroll.", 409);

    if (period.status !== "CALCULATED" || period.recalculationPending) {
      throw new AppError("Complete the current payroll calculation before approval.", 400);
    }

    await tx.payrollItem.updateMany({
      where: { companyId, periodId, status: { not: "PAID" } },
      data: {
        status: "APPROVED",
        approvedAt: new Date(),
      },
    });

    const approvedPeriod = await tx.payrollPeriod.update({
      where: { id: periodId },
      data: { status: "APPROVED" },
      include: {
        items: {
          include: {
            employee: true,
            lines: true,
          },
        },
      },
    });
    await writeAudit(tx, { companyId, actorUserId: actorId, action: "APPROVE", module: "payroll", resource: "payroll_period", resourceId: periodId });
    return approvedPeriod;
  }, transactionOptions);
};

export const finalizePayroll = async (companyId, periodId, actorId) => {
  return prisma.$transaction(async (tx) => {
    const period = await tx.payrollPeriod.findFirst({
      where: {
        id: periodId,
        companyId,
        deletedAt: null,
      },
    });

    if (!period) {
      throw new AppError("Payroll period not found.", 404);
    }
    if (period.isActive === false) throw new AppError("Activate this payroll period before finalizing payroll.", 409);

    if (period.status !== "APPROVED") {
      throw new AppError("Payroll must be approved before finalization.", 400);
    }

    await tx.payrollItem.updateMany({
      where: { companyId, periodId, status: { not: "PAID" } },
      data: { status: "FINALIZED" },
    });

    const [existingPayments, outstandingAdjustments] = await Promise.all([
      tx.payrollDisbursement.findMany({ where: { companyId, periodId }, select: { status: true } }),
      tx.payrollAdjustment.count({ where: { companyId, originPeriodId: periodId, status: "OUTSTANDING" } }),
    ]);
    const hasPaidEmployees = existingPayments.some((row) => row.status === "PAID");
    const allEmployeesPaid = existingPayments.length > 0 && existingPayments.every((row) => row.status === "PAID");
    const nextPeriodStatus = allEmployeesPaid
      ? (outstandingAdjustments > 0 ? "PARTIALLY_PAID" : "PAID")
      : (hasPaidEmployees ? "PARTIALLY_PAID" : "FINALIZED");
    const finalizedPeriod = await tx.payrollPeriod.update({
      where: { id: periodId },
      data: { status: nextPeriodStatus },
      include: {
        items: {
          include: {
            employee: true,
            lines: true,
          },
        },
      },
    });
    await writeAudit(tx, { companyId, actorUserId: actorId, action: "APPROVE", module: "payroll", resource: "payroll_period", resourceId: periodId, metadata: { finalized: true } });
    return finalizedPeriod;
  }, transactionOptions);
};

export const getPeriod = async (companyId, periodId) => {
  const period = await prisma.payrollPeriod.findFirst({
    where: {
      id: periodId,
      companyId,
      deletedAt: null,
    },
    include: {
      items: {
        include: {
          employee: true, lines: true, disbursement: true,
          salary: { include: { structure: true } },
        },
      },
      calculationVersions: { orderBy: { version: "desc" }, take: 10 },
      adjustments: { where: { status: { in: ["OUTSTANDING", "PENDING_APPROVAL"] } }, include: { employee: true }, orderBy: { createdAt: "desc" } },
      appliedAdjustments: { include: { employee: true, originPeriod: { select: { id: true, name: true } } }, orderBy: { createdAt: "desc" } },
    },
  });

  if (!period) {
    throw new AppError("Payroll period not found.", 404);
  }

  return period;
};

export const getEmployeePayrollHistory = async (companyId, employeeId) => {
  const employee = await prisma.employee.findFirst({
    where: {
      id: employeeId,
      companyId,
    },
  });

  if (!employee) {
    throw new AppError("Employee not found.", 404);
  }

  return prisma.payrollItem.findMany({
    where: {
      companyId,
      employeeId,
    },
    include: {
      period: true,
      lines: true,
      disbursement: { select: { status: true, amount: true, paidAt: true, externalReference: true, providerStatus: true, failureReason: true } },
    },
    orderBy: {
      createdAt: "desc",
    },
  });
};

export { getCompanyId };


/**
 * Reopen a reviewed payroll for a new immutable calculation version.
 * Paid transfers are preserved; revised differences become future payroll adjustments.
 * Any transfer with an uncertain provider outcome blocks reopening until reconciled.
 */
export const reopenPayrollForCorrection = async (companyId, periodId, actorId, reason) => {
  const normalizedReason = String(reason ?? "").trim();
  if (normalizedReason.length < 8) throw new AppError("Please provide a correction reason of at least 8 characters.", 400);

  return prisma.$transaction(async (tx) => {
    const period = await tx.payrollPeriod.findFirst({ where: { id: periodId, companyId, deletedAt: null } });
    if (!period) throw new AppError("Payroll period not found.", 404);
    if (!["APPROVED", "FINALIZED", "PAID", "PARTIALLY_PAID"].includes(period.status)) {
      throw new AppError("Only approved, finalized or paid payroll can be reopened for a documented recalculation.", 400);
    }
    await assertPayrollHasNoUncertainTransfers(tx, companyId, periodId);
    const appliedAdjustment = await tx.payrollAdjustment.findFirst({
      where: { originPeriodId: periodId, companyId, appliedPeriodId: { not: null }, status: { in: ["OUTSTANDING", "SETTLED"] } },
      select: { id: true, employeeId: true },
    });
    if (appliedAdjustment) throw new AppError("This payroll already has an adjustment applied to a later payroll. Its history is locked; create a new corrective adjustment instead.", 409, { adjustmentId: appliedAdjustment.id });

    const currentVersion = Number(period.currentCalculationVersion || 1);
    const currentVersionRow = await tx.payrollCalculationVersion.findUnique({ where: { periodId_version: { periodId, version: currentVersion } } });
    if (currentVersionRow && !currentVersionRow.snapshot) {
      const preservedSnapshot = await createPayrollRowsSnapshot(tx, companyId, periodId, currentVersion);
      await tx.payrollCalculationVersion.update({ where: { id: currentVersionRow.id }, data: { snapshot: preservedSnapshot } });
    }
    const nextVersion = currentVersion + 1;
    await tx.payrollCalculationVersion.create({
      data: { companyId, periodId, version: nextVersion, reason: normalizedReason, snapshot: Prisma.DbNull, createdBy: actorId },
    });
    await tx.payrollItem.updateMany({
      where: { companyId, periodId, status: { not: "PAID" } },
      data: { status: "CALCULATED", approvedAt: null },
    });
    // A prepared but not submitted batch can be refreshed against the recalculated amounts.
    await tx.payrollPayoutBatch.updateMany({
      where: { companyId, periodId, status: { in: ["PREPARED", "APPROVED", "FAILED", "PARTIAL"] } },
      data: { status: "PREPARED", preparationFingerprint: null, previewedAt: null, approvedBy: null, approvedAt: null, employeeCount: 0, salaryAmount: "0.00", estimatedFeeAmount: "0.00", reservedAmount: "0.00", validationResults: Prisma.DbNull },
    });
    const updated = await tx.payrollPeriod.update({
      where: { id: periodId },
      data: { status: "CALCULATED", currentCalculationVersion: nextVersion, recalculationPending: true },
    });
    await writeAudit(tx, {
      companyId, actorUserId: actorId, action: "UPDATE", module: "payroll", resource: "payroll_period", resourceId: periodId,
      metadata: { event: "REOPENED_FOR_VERSIONED_RECALCULATION", previousStatus: period.status, previousVersion: period.currentCalculationVersion, nextVersion, reason: normalizedReason, paidDisbursementsPreserved: true },
    });
    return updated;
  }, transactionOptions);
};

export const listPayrollAdjustments = async (companyId, periodId) => {
  const period = await prisma.payrollPeriod.findFirst({ where: { id: periodId, companyId, deletedAt: null }, select: { id: true } });
  if (!period) throw new AppError("Payroll period not found.", 404);
  return prisma.payrollAdjustment.findMany({ where: { companyId, originPeriodId: periodId }, include: { employee: { select: { id: true, employeeNumber: true, firstName: true, lastName: true } }, appliedPeriod: { select: { id: true, name: true, status: true } } }, orderBy: { createdAt: "desc" } });
};

export const approvePayrollAdjustment = async (companyId, periodId, adjustmentId, actorId) => {
  return prisma.$transaction(async (tx) => {
    const adjustment = await tx.payrollAdjustment.findFirst({
      where: { id: adjustmentId, companyId, originPeriodId: periodId, adjustmentType: "DEDUCTION", status: "PENDING_APPROVAL", appliedPeriodId: null },
      include: { employee: { select: { id: true, employeeNumber: true, firstName: true, lastName: true } }, originPeriod: { select: { id: true, name: true } } },
    });
    if (!adjustment) throw new AppError("Pending payroll recovery adjustment not found or already actioned.", 404);
    const updated = await tx.payrollAdjustment.update({
      where: { id: adjustment.id },
      data: { status: "OUTSTANDING", approvedBy: actorId, approvedAt: new Date() },
    });
    await writeAudit(tx, {
      companyId, actorUserId: actorId, action: "APPROVE", module: "payroll", resource: "payroll_adjustment", resourceId: adjustment.id,
      metadata: { employeeId: adjustment.employeeId, originPeriodId: periodId, amount: money(adjustment.amount).toFixed(2), adjustmentType: adjustment.adjustmentType, approvedForFuturePayroll: true },
    });
    return updated;
  }, transactionOptions);
};

const disbursementInclude = {
  employee: { select: { id: true, employeeNumber: true, firstName: true, middleName: true, lastName: true, email: true } },
  payrollItem: { select: { id: true, netSalary: true, status: true } },
};

export const listPayrollDisbursements = async (companyId, periodId) => {
  const period = await prisma.payrollPeriod.findFirst({ where: { id: periodId, companyId, deletedAt: null }, select: { id: true } });
  if (!period) throw new AppError("Payroll period not found.", 404);
  return prisma.payrollDisbursement.findMany({ where: { companyId, periodId }, include: disbursementInclude, orderBy: [{ status: "asc" }, { createdAt: "asc" }] });
};

export const preparePayrollDisbursements = async (companyId, periodId, actorId) => {
  return prisma.$transaction(async (tx) => {
    const period = await tx.payrollPeriod.findFirst({ where: { id: periodId, companyId, deletedAt: null } });
    if (!period) throw new AppError("Payroll period not found.", 404);
    if (period.isActive === false) throw new AppError("Activate this payroll period before preparing payments.", 409);
    if (!['FINALIZED', 'PARTIALLY_PAID'].includes(period.status)) throw new AppError("Only finalized payroll with unpaid employees can be prepared for disbursement.", 400);

    const items = await tx.payrollItem.findMany({ where: { companyId, periodId, status: "FINALIZED", disbursement: null }, orderBy: { employeeId: "asc" } });
    if (!items.length) {
      const existingRows = await tx.payrollDisbursement.findMany({ where: { companyId, periodId }, include: disbursementInclude, orderBy: { createdAt: "asc" } });
      if (existingRows.length) return existingRows;
      throw new AppError("There are no finalized unpaid payroll items to disburse.", 400);
    }
    const negative = items.find((item) => money(item.netSalary).isNegative());
    if (negative) throw new AppError("Payroll contains a negative net salary. Correct the payroll before preparing payments.", 400, { employeeId: negative.employeeId });
    const payable = items.filter((item) => money(item.netSalary).greaterThan(0));
    if (!payable.length) throw new AppError("No employees have a positive net salary in this period.", 400);

    await tx.payrollDisbursement.createMany({ data: payable.map((item) => ({
      companyId, periodId, payrollItemId: item.id, employeeId: item.employeeId,
      amount: money(item.netSalary).toFixed(2), currency: "NGN", status: "PENDING",
      method: "MANUAL_BANK_TRANSFER", createdBy: actorId,
    })) });
    await writeAudit(tx, { companyId, actorUserId: actorId, action: "CREATE", module: "payroll", resource: "payroll_disbursement_batch", resourceId: periodId, metadata: { count: payable.length, totalAmount: payable.reduce((sum, item) => sum.plus(item.netSalary), new Decimal(0)).toFixed(2) } });
    return tx.payrollDisbursement.findMany({ where: { companyId, periodId }, include: disbursementInclude, orderBy: { createdAt: "asc" } });
  }, transactionOptions);
};

export const updatePayrollDisbursement = async (companyId, disbursementId, actorId, input) => {
  const status = String(input.status ?? "").toUpperCase();
  if (!["PAID", "FAILED", "PENDING"].includes(status)) throw new AppError("Unsupported disbursement status.", 400);
  const reference = String(input.externalReference ?? "").trim();
  const note = String(input.note ?? "").trim();
  if (status === "PAID" && reference.length < 3) throw new AppError("Enter the bank/provider transaction reference before marking a payout as paid.", 400);
  if (status === "FAILED" && note.length < 4) throw new AppError("Provide a short reason for the failed payment.", 400);

  return prisma.$transaction(async (tx) => {
    const record = await tx.payrollDisbursement.findFirst({ where: { id: disbursementId, companyId } });
    if (!record) throw new AppError("Payroll disbursement not found.", 404);
    if (record.status === "PAID") throw new AppError("A recorded paid disbursement cannot be edited. Use a documented reversal/correction process.", 409);
    if (record.provider) {
      throw new AppError("Provider-managed salary transfers cannot be manually reconciled or retried. Verify the transfer status first and inspect the provider dashboard for failures.", 409);
    }
    const period = await tx.payrollPeriod.findFirst({ where: { id: record.periodId, companyId, deletedAt: null } });
    if (!period || !["FINALIZED", "PARTIALLY_PAID", "PAID"].includes(period.status)) throw new AppError("Disbursement is not available for this payroll status.", 409);

    const updated = await tx.payrollDisbursement.update({
      where: { id: record.id },
      data: {
        status,
        externalReference: status === "PAID" ? reference : (input.externalReference === undefined ? record.externalReference : (reference || null)),
        note: note || record.note,
        paidAt: status === "PAID" ? new Date() : null,
        updatedBy: actorId,
      },
      include: disbursementInclude,
    });
    if (status === "PAID") {
      await tx.payrollItem.updateMany({ where: { id: record.payrollItemId, companyId }, data: { status: "PAID" } });
      await settleAppliedAdjustments(tx, companyId, record.payrollItemId);
    }
    const all = await tx.payrollDisbursement.findMany({ where: { companyId, periodId: record.periodId }, select: { status: true } });
    const outstandingAdjustments = await tx.payrollAdjustment.count({ where: { companyId, originPeriodId: record.periodId, status: "OUTSTANDING" } });
    const allPaid = all.length > 0 && all.every((row) => row.status === "PAID");
    if (allPaid) {
      await tx.payrollPeriod.update({ where: { id: record.periodId }, data: { status: outstandingAdjustments ? "PARTIALLY_PAID" : "PAID" } });
      await tx.payrollItem.updateMany({ where: { companyId, periodId: record.periodId, status: { not: "PAID" } }, data: { status: "PAID" } });
      if (!outstandingAdjustments) await tx.dailyBonus.updateMany({ where: { companyId, payrollPeriodId: record.periodId, status: "APPROVED" }, data: { status: "PAID" } });
    } else if (all.some((row) => row.status === "PAID")) {
      await tx.payrollPeriod.update({ where: { id: record.periodId }, data: { status: "PARTIALLY_PAID" } });
    } else if (period.status === "PAID" || period.status === "PARTIALLY_PAID") {
      const hasPaidEmployee = all.some((row) => row.status === "PAID");
      await tx.payrollPeriod.update({ where: { id: record.periodId }, data: { status: hasPaidEmployee ? "PARTIALLY_PAID" : "FINALIZED" } });
    }
    await writeAudit(tx, { companyId, actorUserId: actorId, action: "UPDATE", module: "payroll", resource: "payroll_disbursement", resourceId: record.id, metadata: { previousStatus: record.status, status, externalReference: status === "PAID" ? reference : undefined, note: note || undefined } });
    return updated;
  }, transactionOptions);
};
