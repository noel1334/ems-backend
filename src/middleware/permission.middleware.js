import { AppError } from "../common/errors/AppError.js";
import prisma from "../config/database.js";
import { isTenantAssignablePermission } from "../modules/rbac/rbac.policy.js";

const loadAccessContext = async (req) => {
  if (!req.user?.userId) throw new AppError("Authentication required", 401, "AUTHENTICATION_REQUIRED");
  const user = await prisma.user.findUnique({
    where: { id: req.user.userId },
    select: {
      id: true, companyId: true, status: true,
      employee: { select: { id: true } },
      roles: { where: { role: { isActive: true } }, include: { role: { include: { permissions: { include: { permission: true } } } } } },
    },
  });
  if (!user) throw new AppError("User not found", 401, "USER_NOT_FOUND");
  if (user.status !== "ACTIVE") throw new AppError("User account is not active", 403, "ACCOUNT_NOT_ACTIVE");
  if (req.tenant?.id && user.companyId !== req.tenant.id) throw new AppError("User does not belong to this company", 403, "TENANT_ACCESS_DENIED");
  const isSuperAdmin = user.companyId === null && user.roles.some(({ role }) => role.name === "SUPER_ADMIN" && role.scope === "SYSTEM" && role.companyId === null);
  return { user, isSuperAdmin };
};

const hasOnlyEmployeeRole = ({ user }) => {
  const names = user.roles.map(({ role }) => String(role.name || "").toUpperCase());
  return names.length > 0 && names.every((name) => name === "EMPLOYEE");
};

const hasExactPermission = ({ user, isSuperAdmin }, moduleName, resource, action) => {
  if (isSuperAdmin) return true;
  return user.roles.some(({ role }) => {
    if (user.companyId === null || role.scope !== "COMPANY" || role.companyId !== user.companyId) return false;
    return role.permissions.some(({ permission }) => permission.isActive && permission.module === moduleName && permission.resource === resource && permission.action === action && isTenantAssignablePermission(permission));
  });
};

const companyAdminAttendanceApproval = ({ user }, moduleName, resource, action) =>
  Boolean(user.companyId) && moduleName === "attendance" && resource === "attendance" && action === "APPROVE" &&
  user.roles.some(({ role }) => role.name === "COMPANY_ADMIN" && role.scope === "COMPANY" && role.companyId === user.companyId);

const payrollAdminDelete = ({ user }, moduleName, resource, action) =>
  Boolean(user.companyId) && moduleName === "payroll" && resource === "runs" && action === "DELETE" &&
  user.roles.some(({ role }) => ["COMPANY_ADMIN", "FINANCE_ADMIN"].includes(role.name) && role.scope === "COMPANY" && role.companyId === user.companyId);

export const requirePermission = (moduleName, resource, action) => async (req, res, next) => {
  try {
    const context = await loadAccessContext(req);
    if (!hasExactPermission(context, moduleName, resource, action) && !payrollAdminDelete(context, moduleName, resource, action) && !companyAdminAttendanceApproval(context, moduleName, resource, action)) {
      throw new AppError(`Permission denied: ${moduleName}.${resource}.${action}`, 403, "PERMISSION_DENIED");
    }
    req.permission = { module: moduleName, resource, action, grantedBy: context.isSuperAdmin ? "SUPER_ADMIN" : "ROLE" };
    return next();
  } catch (error) { return next(error); }
};

// Allows a dashboard endpoint to load when the user has at least one exact
// section permission. Resource-level checks are intentionally not collapsed.
export const requireAnyPermission = (...requirements) => async (req, res, next) => {
  try {
    const context = await loadAccessContext(req);
    const granted = requirements.find(([moduleName, resource, action]) => hasExactPermission(context, moduleName, resource, action));
    if (!granted) throw new AppError("Permission denied", 403, "PERMISSION_DENIED");
    req.permission = { module: granted[0], resource: granted[1], action: granted[2], grantedBy: context.isSuperAdmin ? "SUPER_ADMIN" : "ROLE" };
    return next();
  } catch (error) { return next(error); }
};

// Employee-directory reads are company-wide only with employees.employees.READ.
// A self-service employee may use the same endpoint, but the query is forced to
// their linked employee record and the detail route accepts only that ID.
export const requireEmployeeDirectoryRead = async (req, res, next) => {
  try {
    const context = await loadAccessContext(req);
    // A pure EMPLOYEE role is always self-scoped, even when an old role snapshot
    // still contains the company-wide employees.READ grant. For compatibility
    // during rollout, either the dedicated self.READ grant or the legacy
    // employees.employees.READ grant may open this endpoint, but the query is
    // still forced to the linked employee record.
    const employeeOnly = hasOnlyEmployeeRole(context);
    const hasDirectoryRead = hasExactPermission(context, "employees", "employees", "READ");
    const hasSelfRead = hasExactPermission(context, "self", "self", "READ");
    if (!employeeOnly && hasDirectoryRead) return next();
    if (!(hasSelfRead || (employeeOnly && hasDirectoryRead)) || !context.user.employee?.id) {
      throw new AppError("Permission denied: employees.employees.READ", 403, "PERMISSION_DENIED");
    }
    const ownId = context.user.employee.id;
    if (req.params?.id && req.params.id !== ownId) throw new AppError("You can only view your own employee record", 403, "EMPLOYEE_SELF_SCOPE_DENIED");
    req.employeeSelfScope = true;
    req.employeeId = ownId;
    return next();
  } catch (error) { return next(error); }
};

// Profile subresources allow normal HR/admin permission OR the separate self
// permission, but a self grant is always bound to the employee linked to user.
export const requireEmployeeProfilePermission = (action) => async (req, res, next) => {
  try {
    const context = await loadAccessContext(req);
    // Company-wide profile grants must not widen a pure EMPLOYEE account.
    const employeeOnly = hasOnlyEmployeeRole(context);
    const hasSelfAction = hasExactPermission(context, "self", "self", action);
    const hasLegacyRead = action === "READ" && (
      hasExactPermission(context, "employees", "employee-profile", "READ") ||
      hasExactPermission(context, "employees", "employees", "READ")
    );
    if (!employeeOnly && hasExactPermission(context, "employees", "employee-profile", action)) return next();
    if (!(hasSelfAction || (employeeOnly && hasLegacyRead)) || !context.user.employee?.id) {
      throw new AppError(`Permission denied: employees.employee-profile.${action}`, 403, "PERMISSION_DENIED");
    }
    const ownId = context.user.employee.id;
    if (req.params?.id && req.params.id !== ownId) throw new AppError("You can only access your own employee profile", 403, "EMPLOYEE_SELF_SCOPE_DENIED");
    req.employeeSelfScope = true;
    req.employeeId = ownId;
    return next();
  } catch (error) { return next(error); }
};

export default requirePermission;
