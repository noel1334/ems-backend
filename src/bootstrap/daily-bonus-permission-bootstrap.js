import prisma from "../config/database.js";

const DAILY_BONUS = { module: "payroll", resource: "daily-bonuses" };
const ACTIONS = ["READ", "CREATE", "UPDATE", "APPROVE", "MANAGE"];

// HR roles with employee-update rights can submit bonuses. Payroll approvers
// and Company Admins can configure policies and approve/reject submitted entries.
export async function reconcileDailyBonusPermissions() {
  return prisma.$transaction(async (tx) => {
    const catalog = {};
    for (const action of ACTIONS) {
      catalog[action] = await tx.permission.upsert({
        where: { module_resource_action: { ...DAILY_BONUS, action } },
        update: { isActive: true, description: `Daily employee bonus ${action.toLowerCase()} permission.` },
        create: { ...DAILY_BONUS, action, isActive: true, description: `Daily employee bonus ${action.toLowerCase()} permission.` },
      });
    }
    const roles = await tx.role.findMany({
      where: { companyId: { not: null }, scope: "COMPANY", isActive: true },
      select: { id: true, name: true, permissions: { select: { permission: { select: { module: true, resource: true, action: true, isActive: true } } } } },
    });
    const grants = [];
    for (const role of roles) {
      const has = (module, resource, action) => role.permissions.some(({ permission }) => permission.isActive && permission.module === module && permission.resource === resource && permission.action === action);
      const submitter = has("employees", "employees", "UPDATE") || role.name === "COMPANY_ADMIN";
      const approver = has("payroll", "runs", "APPROVE") || role.name === "COMPANY_ADMIN";
      const allowed = new Set();
      if (submitter) ["READ", "CREATE", "UPDATE"].forEach((action) => allowed.add(action));
      if (approver) ACTIONS.forEach((action) => allowed.add(action));
      for (const action of allowed) grants.push({ roleId: role.id, permissionId: catalog[action].id });
    }
    const result = grants.length ? await tx.rolePermission.createMany({ data: grants, skipDuplicates: true }) : { count: 0 };
    const summary = { activeCompanyRolesChecked: roles.length, rolePermissionGrantsAdded: result.count, permissionActions: ACTIONS };
    console.info(JSON.stringify({ message: "Daily bonus permission reconciliation", ...summary }));
    return summary;
  });
}
