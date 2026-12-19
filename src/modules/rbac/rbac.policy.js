/**
 * Policy for roles that belong to a company tenant.
 * Permissions themselves remain platform-defined in prisma/seed.js.
 */
export const RESERVED_SYSTEM_ROLE_NAMES = new Set([
  "SUPER_ADMIN",
  "COMPANY_ADMIN",
  "HR_ADMIN",
  "FINANCE_ADMIN",
  "EMPLOYEE",
  "STORE_KEEPER",
]);

export function normalizedRoleName(name) {
  return String(name ?? "").trim().toUpperCase().replace(/[\s-]+/g, "_");
}

export function isReservedSystemRoleName(name) {
  return RESERVED_SYSTEM_ROLE_NAMES.has(normalizedRoleName(name));
}

/**
 * Company roles may not receive platform-only permissions. The list is
 * intentionally conservative: platform settings and creating/deleting tenants
 * are never tenant-admin capabilities.
 */
export function isTenantAssignablePermission(permission) {
  if (!permission || permission.isActive !== true) return false;
  if (["system", "platform"].includes(String(permission.module).toLowerCase())) return false;
  if (
    String(permission.module).toLowerCase() === "company" &&
    String(permission.resource).toLowerCase() === "company" &&
    ["CREATE", "DELETE"].includes(String(permission.action).toUpperCase())
  ) return false;
  return true;
}

export function isGrantableToTenant(permission) {
  return isTenantAssignablePermission(permission);
}

/**
 * The built-in Employee role is a fixed, least-privilege tenant role. Its
 * self-service permissions are intentionally not held by administrators,
 * because those permissions authorize the employee's own /me resources.
 * Company-scoped role lookup and reserved-name protection ensure this cannot
 * be used to delegate a custom or platform role.
 */
export function isBuiltInEmployeeRole(role, companyId) {
  return Boolean(
    role &&
    role.name === "EMPLOYEE" &&
    role.scope === "COMPANY" &&
    role.companyId === companyId &&
    role.isActive === true
  );
}
