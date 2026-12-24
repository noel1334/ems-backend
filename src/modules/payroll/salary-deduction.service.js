import { Prisma } from "@prisma/client";
import Decimal from "decimal.js";
import prisma from "../../config/database.js";
import AppError from "../../common/errors/AppError.js";
import { writeAudit } from "../../common/utils/audit.js";

const start = (d) => new Date(`${d}T00:00:00.000Z`);
const end = (d) => new Date(`${d}T23:59:59.999Z`);
const money = (v) => new Decimal(v ?? 0).toFixed(2);
const locked = ["PROCESSING", "CALCULATED", "APPROVED", "FINALIZED", "PARTIALLY_PAID", "PAID"];
const employeeSelect = { id: true, employeeNumber: true, firstName: true, lastName: true, department: { select: { id: true, name: true } } };
const mapRow = (r) => ({ ...r, amount: money(r.amount), employee: r.employee ?? null });

export const listSalaryDeductions = async (companyId, query) => {
 const where = { companyId, ...(query.status ? { status: query.status } : {}), ...(query.employeeId ? { employeeId: query.employeeId } : {}), ...(query.from || query.to ? { deductionDate: { ...(query.from ? { gte: start(query.from) } : {}), ...(query.to ? { lte: end(query.to) } : {}) } } : {}) };
 const [items,total,groups] = await prisma.$transaction([
  prisma.salaryDeduction.findMany({ where, include: { employee: { select: employeeSelect } }, orderBy: [{ deductionDate: "desc" },{ createdAt: "desc" }], skip: (query.page-1)*query.limit, take: query.limit }),
  prisma.salaryDeduction.count({ where }),
  prisma.salaryDeduction.groupBy({ by: ["status"], where, _count: { _all: true }, _sum: { amount: true } }),
 ]);
 const summary = Object.fromEntries(["PENDING","APPROVED","REJECTED","APPLIED"].map(k => { const x=groups.find(g=>g.status===k); return [k.toLowerCase(), { count:x?._count?._all ?? 0, amount:money(x?._sum?.amount) }]; }));
 return { items: items.map(mapRow), pagination: { page:query.page, limit:query.limit, total, pages:Math.ceil(total/query.limit) }, summary };
};

export const createSalaryDeduction = async (companyId, actorId, input) => prisma.$transaction(async tx => {
 const employee = await tx.employee.findFirst({ where:{ id:input.employeeId, companyId }, select:{ id:true, employmentStatus:true } });
 if (!employee) throw new AppError("Employee was not found in this company.",404);
 if (employee.employmentStatus !== "ACTIVE") throw new AppError("Salary deductions can only be recorded for active employees.",409);
 const period = await tx.payrollPeriod.findFirst({ where:{ companyId, deletedAt:null, startDate:{ lte:end(input.deductionDate) }, endDate:{ gte:start(input.deductionDate) } }, orderBy:{ startDate:"desc" } });
 if (period?.status === "PROCESSING") throw new AppError("This payroll period is processing. Try again after it completes.",409);
 if (period?.status === "PAID") throw new AppError("This payroll period is already paid. Do not alter historical pay; record an authorized recovery against a future payroll period instead.",409);
 const row = await tx.salaryDeduction.create({ data:{ companyId, employeeId:input.employeeId, deductionDate:start(input.deductionDate), amount:money(input.amount), reason:input.reason, category:input.category || "OTHER", reference:input.reference || null, status:"PENDING", createdByUserId:actorId, payrollPeriodId:period?.id ?? null }, include:{ employee:{ select:employeeSelect } } });
 await writeAudit(tx,{ companyId, actorUserId:actorId, action:"CREATE", module:"payroll", resource:"salary_deduction", resourceId:row.id, metadata:{ employeeId:row.employeeId, amount:money(row.amount), reason:row.reason, category:row.category, deductionDate:row.deductionDate, payrollPeriodId:row.payrollPeriodId } });
 return mapRow(row);
});


export const createSalaryDeductionBatch = async (companyId, actorId, input) => {
 const ids = [...new Set(input.entries.map((entry) => entry.employeeId))];
 if (ids.length !== input.entries.length) throw new AppError("An employee can only appear once in a deduction batch.", 400);
 const employees = await prisma.employee.findMany({ where: { companyId, id: { in: ids }, employmentStatus: "ACTIVE" }, select: { id: true } });
 if (employees.length !== ids.length) throw new AppError("One or more selected employees are not active members of this company.", 400);
 const deductionDate = start(input.deductionDate);
 const period = await prisma.payrollPeriod.findFirst({ where: { companyId, deletedAt: null, startDate: { lte: end(input.deductionDate) }, endDate: { gte: deductionDate } }, orderBy: { startDate: "desc" } });
 if (period?.status === "PROCESSING") throw new AppError("This payroll period is processing. Try again after it completes.", 409);
 if (period?.status === "PAID") throw new AppError("This payroll period is already paid. Record an authorised recovery against a future payroll period instead.", 409);
 const created = await prisma.$transaction(async (tx) => {
  const rows = [];
  for (const entry of input.entries) {
   const amount = new Decimal(entry.amount ?? input.amount);
   if (!amount.isFinite() || amount.lte(0)) throw new AppError("Every employee must have a valid deduction amount greater than zero.", 400);
   const row = await tx.salaryDeduction.create({
    data: { companyId, employeeId: entry.employeeId, deductionDate, amount: amount.toFixed(2), reason: input.reason, category: input.category || "OTHER", reference: input.reference || null, status: "PENDING", createdByUserId: actorId, payrollPeriodId: period?.id ?? null },
    include: { employee: { select: employeeSelect } },
   });
   rows.push(row);
   await writeAudit(tx, { companyId, actorUserId: actorId, action: "CREATE", module: "payroll", resource: "salary_deduction", resourceId: row.id, metadata: { event: "BATCH_ASSIGNMENT", employeeId: row.employeeId, amount: amount.toFixed(2), reason: row.reason, category: row.category, deductionDate, payrollPeriodId: row.payrollPeriodId } });
  }
  return rows;
 }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
 return { created: created.length, totalAmount: money(created.reduce((sum, row) => sum.plus(row.amount), new Decimal(0))), items: created.map(mapRow) };
};

export const approveSalaryDeduction = async (companyId, actorId, id) => prisma.$transaction(async tx => {
 const row = await tx.salaryDeduction.findFirst({ where:{ id, companyId } });
 if (!row) throw new AppError("Salary deduction not found.",404);
 if (row.status !== "PENDING") throw new AppError("Only pending salary deductions can be approved.",409);
 const isCompanyAdmin = row.createdByUserId === actorId
  ? Boolean(await tx.user.findFirst({
      where: {
       id: actorId,
       companyId,
       status: "ACTIVE",
       roles: { some: { role: { isActive: true, scope: "COMPANY", companyId, name: "COMPANY_ADMIN" } } },
      },
      select: { id: true },
     }))
  : false;
 if (row.createdByUserId === actorId && !isCompanyAdmin) {
  throw new AppError("For separation of duties, only a Company Admin may approve a deduction they personally recorded.",403);
 }
 const period = row.payrollPeriodId ? await tx.payrollPeriod.findFirst({ where:{ id:row.payrollPeriodId, companyId } }) : null;
 if (period?.status === "PAID") throw new AppError("This payroll is already paid. Record a future-period recovery instead.",409);
 const updated = await tx.salaryDeduction.update({ where:{ id }, data:{ status:"APPROVED", approvedByUserId:actorId, approvedAt:new Date() }, include:{ employee:{ select:employeeSelect } } });
 await writeAudit(tx,{ companyId, actorUserId:actorId, action:"APPROVE", module:"payroll", resource:"salary_deduction", resourceId:id, metadata:{ amount:money(row.amount), employeeId:row.employeeId, reason:row.reason, selfApprovalOverride: row.createdByUserId === actorId && isCompanyAdmin, approvalAuthority: isCompanyAdmin ? "COMPANY_ADMIN" : "SALARY_DEDUCTION_APPROVE_PERMISSION" } });
 if (period && ["CALCULATED","APPROVED","FINALIZED","PARTIALLY_PAID"].includes(period.status)) await tx.payrollPeriod.update({ where:{ id:period.id }, data:{ recalculationPending:true } });
 return mapRow(updated);
});

export const rejectSalaryDeduction = async (companyId, actorId, id, reason) => prisma.$transaction(async tx => {
 const row=await tx.salaryDeduction.findFirst({where:{id,companyId}}); if(!row) throw new AppError("Salary deduction not found.",404); if(row.status!=="PENDING") throw new AppError("Only pending deductions can be rejected.",409);
 const updated=await tx.salaryDeduction.update({where:{id},data:{status:"REJECTED",rejectionReason:reason},include:{employee:{select:employeeSelect}}});
 await writeAudit(tx,{companyId,actorUserId:actorId,action:"REJECT",module:"payroll",resource:"salary_deduction",resourceId:id,metadata:{reason,employeeId:row.employeeId}}); return mapRow(updated);
});

export const deleteSalaryDeduction = async (companyId, actorId, id) => prisma.$transaction(async tx => {
 const row=await tx.salaryDeduction.findFirst({where:{id,companyId}}); if(!row) throw new AppError("Salary deduction not found.",404); if(!["PENDING","REJECTED","APPROVED"].includes(row.status) || row.appliedAt) throw new AppError("Only deductions that have not been applied to payroll can be deleted.",409);
 const period = row.payrollPeriodId ? await tx.payrollPeriod.findFirst({ where: { id: row.payrollPeriodId, companyId } }) : null;
 if (period?.status === "PAID") throw new AppError("This payroll is already paid. The deduction must remain in the audit history.",409);
 await tx.salaryDeduction.delete({where:{id}});
 if (period && ["CALCULATED","APPROVED","FINALIZED","PARTIALLY_PAID"].includes(period.status)) await tx.payrollPeriod.update({ where: { id: period.id }, data: { recalculationPending: true } });
 await writeAudit(tx,{companyId,actorUserId:actorId,action:"DELETE",module:"payroll",resource:"salary_deduction",resourceId:id,metadata:{employeeId:row.employeeId,amount:money(row.amount),reason:row.reason,status:row.status}}); return {id,deleted:true};
});
