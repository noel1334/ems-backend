import prisma from "../../config/database.js";
import AppError from "../../common/errors/AppError.js";

const startOfDay = (value) => {
  const d = value ? new Date(value) : new Date();
  if (Number.isNaN(d.getTime())) throw new AppError("Invalid date", 400, "INVALID_DATE");
  d.setHours(0, 0, 0, 0); return d;
};
const endOfDay = (d) => { const x = new Date(d); x.setHours(23,59,59,999); return x; };
const monthRange = (year, month) => {
  const now = new Date(); const y = Number(year) || now.getFullYear(); const m = (Number(month) || (now.getMonth()+1))-1;
  return { start: new Date(y,m,1), end: new Date(y,m+1,0,23,59,59,999), year:y, month:m+1 };
};

export const getOverview = async ({ companyId, userId, date }) => {
  if (!companyId || !userId) throw new AppError("Company dashboard is unavailable for this account", 403, "DASHBOARD_TENANT_REQUIRED");
  const user = await prisma.user.findFirst({
    where: { id: userId, companyId, status: "ACTIVE" },
    select: {
      roles: { where: { role: { isActive: true } }, include: { role: { include: { permissions: { include: { permission: true } } } } } },
    },
  });
  if (!user) throw new AppError("Dashboard user was not found in this company", 403, "TENANT_ACCESS_DENIED");

  const roleNames = user.roles.map(({ role }) => String(role.name || "").toUpperCase());
  const employeeOnly = roleNames.length > 0 && roleNames.every((name) => name === "EMPLOYEE");
  const permissionSet = new Set();
  for (const assignment of user.roles) {
    const role = assignment.role;
    if (role.scope !== "COMPANY" || role.companyId !== companyId) continue;
    for (const rp of role.permissions) {
      const p = rp.permission;
      if (p.isActive) permissionSet.add(`${p.module}:${p.resource}:${p.action}`);
    }
  }
  const can = (moduleName, resource, action = "READ") => permissionSet.has(`${moduleName}:${resource}:${action}`);
  const access = {
    employees: !employeeOnly && can("employees", "employees"),
    departments: !employeeOnly && can("departments", "departments"),
    attendance: !employeeOnly && can("attendance", "attendance"),
    leave: !employeeOnly && (can("leave", "requests") || can("leave", "requests", "APPROVE")),
    payroll: !employeeOnly && can("payroll", "runs"),
    devices: !employeeOnly && can("biometrics", "biometrics"),
    scheduling: !employeeOnly && (can("scheduling", "generations") || can("scheduling", "policies")),
    store: !employeeOnly && (can("inventory", "inventory") || can("inventory", "transactions", "READ") || can("inventory", "transactions", "CREATE") || can("inventory", "transactions", "APPROVE")),
    wallet: !employeeOnly && can("wallet", "wallet"),
    payments: !employeeOnly && can("payments", "transactions"),
  };
  const day = startOfDay(date), end = endOfDay(day);
  const result = { date: day.toISOString().slice(0, 10), access };
  const jobs = [];
  const keys = [];
  if (access.employees) { keys.push("employees"); jobs.push(prisma.employee.count({ where: { companyId, employmentStatus: "ACTIVE" } })); }
  if (access.departments) { keys.push("departments"); jobs.push(prisma.department.count({ where: { companyId } })); }
  if (access.attendance) {
    keys.push("attendance");
    jobs.push(Promise.all([
      prisma.attendance.groupBy({ by: ["status"], where: { companyId, attendanceDate: { gte: day, lte: end } }, _count: { _all: true } }),
      prisma.attendance.count({ where: { companyId, attendanceDate: { gte: day, lte: end }, checkInAt: { not: null }, checkOutAt: null, isLocked: false } }),
    ]));
  }
  if (access.leave) { keys.push("leave"); jobs.push(prisma.leaveRequest.count({ where: { companyId, status: "PENDING" } })); }
  if (access.payroll) { keys.push("payroll"); jobs.push(prisma.payrollPeriod.count({ where: { companyId, status: { in: ["DRAFT", "CALCULATED", "APPROVED"] } } })); }
  if (access.devices) { keys.push("biometricDevices"); jobs.push(prisma.attendanceDevice.count({ where: { companyId, isActive: true } })); }
  if (access.scheduling) { keys.push("scheduling"); jobs.push(prisma.scheduleGeneration.count({ where: { companyId, status: "DRAFT" } })); }
  if (access.store) {
    keys.push("store");
    jobs.push(Promise.all([
      can("inventory", "inventory") ? prisma.inventoryItem.count({ where: { companyId, isActive: true } }) : Promise.resolve(null),
      (can("inventory", "transactions") || can("inventory", "transactions", "CREATE") || can("inventory", "transactions", "APPROVE")) ? prisma.inventoryTransaction.count({ where: { companyId, status: "PENDING_EMPLOYEE_CONFIRMATION" } }) : Promise.resolve(null),
    ]));
  }
  if (access.wallet) { keys.push("wallet"); jobs.push(prisma.wallet.findUnique({ where: { companyId }, select: { balance: true, currency: true } })); }
  if (access.payments) { keys.push("payments"); jobs.push(prisma.payment.count({ where: { companyId, status: "PENDING" } })); }
  // Keep dashboard sections independent: a schema/data issue in one optional
  // section must not blank every other section the role is allowed to read.
  const settled = await Promise.allSettled(jobs);
  result.sectionErrors = {};
  settled.forEach((outcome, index) => {
    const key = keys[index];
    if (outcome.status === "rejected") {
      result.sectionErrors[key] = outcome.reason?.message || "This dashboard section could not be loaded.";
      return;
    }
    const value = outcome.value;
    if (key === "employees") result.employees = { active: value };
    else if (key === "departments") result.departments = value;
    else if (key === "attendance") {
      const [groups, open] = value;
      result.attendance = { ...Object.fromEntries(groups.map((item) => [item.status, item._count._all])), open, total: groups.reduce((sum, item) => sum + item._count._all, 0) };
    } else if (key === "leave") result.leave = { pendingRequests: value };
    else if (key === "payroll") result.payroll = { actionablePeriods: value };
    else if (key === "biometricDevices") result.biometricDevices = { active: value };
    else if (key === "scheduling") result.scheduling = { draftGenerations: value };
    else if (key === "store") result.store = { activeItems: value[0], pendingTransactions: value[1] };
    else if (key === "wallet") result.wallet = value ? { balance: Number(value.balance), currency: value.currency } : null;
    else if (key === "payments") result.payments = { pending: value };
  });
  return result;
};

export const getAttendanceDashboard = async ({companyId,from,to,departmentId}) => {
  const start=startOfDay(from), end=endOfDay(to ? new Date(to) : start);
  if (end<start) throw new AppError("Date range is invalid",400,"INVALID_DATE_RANGE");
  const where={companyId,attendanceDate:{gte:start,lte:end},...(departmentId?{employee:{departmentId}}:{})};
  const [byStatus,late,overtime,open,total]=await prisma.$transaction([
    prisma.attendance.groupBy({by:["status"],where,_count:{_all:true}}),
    prisma.attendance.count({where:{...where,lateMinutes:{gt:0}}}),
    prisma.attendance.count({where:{...where,overtimeMinutes:{gt:0}}}),
    prisma.attendance.count({where:{...where,checkInAt:{not:null},checkOutAt:null,isLocked:false}}),
    prisma.attendance.count({where}),
  ]);
  return {from:start.toISOString(),to:end.toISOString(),departmentId:departmentId??null,byStatus:Object.fromEntries(byStatus.map(x=>[x.status,x._count._all])),late,overtime,open,total};
};

export const getLeaveDashboard = async ({companyId}) => {
  const now=new Date();
  const [byStatus,upcoming,onLeaveToday]=await prisma.$transaction([
    prisma.leaveRequest.groupBy({by:["status"],where:{companyId},_count:{_all:true}}),
    prisma.leaveRequest.findMany({where:{companyId,status:"APPROVED",startDate:{gte:now}},orderBy:{startDate:"asc"},take:10,include:{employee:{select:{id:true,employeeNumber:true,firstName:true,lastName:true}},leaveType:{select:{id:true,name:true,code:true}}}}),
    prisma.leaveRequest.count({where:{companyId,status:"APPROVED",startDate:{lte:now},endDate:{gte:now}}}),
  ]);
  return {byStatus:Object.fromEntries(byStatus.map(x=>[x.status,x._count._all])),onLeaveToday,upcoming};
};

export const getPayrollDashboard = async ({companyId,year,month}) => {
  const {start,end,...period}=monthRange(year,month);
  const [periods,items,salaries]=await prisma.$transaction([
    prisma.payrollPeriod.findMany({where:{companyId,deletedAt:null,startDate:{lte:end},endDate:{gte:start}},orderBy:{startDate:"desc"},take:10}),
    prisma.payrollItem.count({where:{companyId,period:{deletedAt:null,startDate:{lte:end},endDate:{gte:start}}}}),
    prisma.employeeSalary.count({where:{companyId,status:"ACTIVE",effectiveFrom:{lte:end},OR:[{effectiveTo:null},{effectiveTo:{gte:start}}]}}),
  ]);
  return {...period,periods,payrollItems:items,activeSalaries:salaries};
};

export const getDeviceDashboard = async ({companyId}) => {
  const devices=await prisma.attendanceDevice.findMany({where:{companyId},orderBy:{name:"asc"},include:{credentials:{select:{id:true,name:true,isActive:true,lastUsedAt:true}}}});
  const now=Date.now();
  return devices.map(d=>{const active=d.credentials.filter(c=>c.isActive&&c.lastUsedAt); const latest=active.reduce((a,c)=>!a||c.lastUsedAt>a?c.lastUsedAt:a,null); return {id:d.id,name:d.name,deviceId:d.deviceId,deviceType:d.deviceType,isActive:d.isActive,lastHeartbeatAt:latest,online:Boolean(latest&&now-latest.getTime()<=5*60*1000)};});
};
