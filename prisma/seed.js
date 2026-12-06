import bcrypt from "bcryptjs";
import prisma from "../src/config/database.js";
import { INDUSTRY_ROLE_TEMPLATES, permissionMatchesRules } from "../src/modules/platform/role-template-definitions.js";

const permissions = [
  {
    module: "audit",
    resource: "audit",
    action: "READ",
    description: "View tenant audit logs",
  },
  {
    module: "audit",
    resource: "audit",
    action: "EXPORT",
    description: "Export tenant audit logs",
  },
  // ============================================================
  // SYSTEM
  // ============================================================
  {
    module: "system",
    resource: "settings",
    action: "READ",
    description: "View system settings",
  },
  {
    module: "system",
    resource: "settings",
    action: "UPDATE",
    description: "Update system settings",
  },

  // ============================================================
  // COMPANY
  // ============================================================
  {
    module: "company",
    resource: "company",
    action: "CREATE",
    description: "Create a company",
  },
  {
    module: "company",
    resource: "company",
    action: "READ",
    description: "View company information",
  },
  {
    module: "company",
    resource: "company",
    action: "UPDATE",
    description: "Update company information",
  },
  {
    module: "company",
    resource: "company",
    action: "DELETE",
    description: "Delete a company",
  },

  // ============================================================
  // USERS
  // ============================================================
  {
    module: "users",
    resource: "users",
    action: "CREATE",
    description: "Create users",
  },
  {
    module: "users",
    resource: "users",
    action: "READ",
    description: "View users",
  },
  {
    module: "users",
    resource: "users",
    action: "UPDATE",
    description: "Update users",
  },
  {
    module: "users",
    resource: "users",
    action: "DELETE",
    description: "Delete users",
  },
  {
    module: "users",
    resource: "users",
    action: "MANAGE",
    description: "Manage user accounts",
  },

  // ============================================================
  // RBAC
  // ============================================================
  {
    module: "rbac",
    resource: "roles",
    action: "CREATE",
    description: "Create roles",
  },
  {
    module: "rbac",
    resource: "roles",
    action: "READ",
    description: "View roles",
  },
  {
    module: "rbac",
    resource: "roles",
    action: "UPDATE",
    description: "Update roles",
  },
  {
    module: "rbac",
    resource: "roles",
    action: "DELETE",
    description: "Delete roles",
  },
  {
    module: "rbac",
    resource: "permissions",
    action: "READ",
    description: "View permissions",
  },
  {
    module: "rbac",
    resource: "permissions",
    action: "MANAGE",
    description: "Manage role permissions",
  },

  // ============================================================
  // DEPARTMENTS
  // ============================================================
  {
    module: "departments",
    resource: "departments",
    action: "CREATE",
    description: "Create departments",
  },
  {
    module: "departments",
    resource: "departments",
    action: "READ",
    description: "View departments",
  },
  {
    module: "departments",
    resource: "departments",
    action: "UPDATE",
    description: "Update departments",
  },
  {
    module: "departments",
    resource: "departments",
    action: "DELETE",
    description: "Delete departments",
  },

  // ============================================================
  // DESIGNATIONS
  // ============================================================
  {
    module: "designations",
    resource: "designations",
    action: "CREATE",
    description: "Create designations",
  },
  {
    module: "designations",
    resource: "designations",
    action: "READ",
    description: "View designations",
  },
  {
    module: "designations",
    resource: "designations",
    action: "UPDATE",
    description: "Update designations",
  },
  {
    module: "designations",
    resource: "designations",
    action: "DELETE",
    description: "Delete designations",
  },

  // ============================================================
  // EMPLOYEES
  // ============================================================
  {
    module: "employees",
    resource: "employees",
    action: "CREATE",
    description: "Create employees",
  },
  {
    module: "employees",
    resource: "employees",
    action: "READ",
    description: "View employees",
  },
  {
    module: "employees",
    resource: "employees",
    action: "UPDATE",
    description: "Update employees",
  },
  {
    module: "employees",
    resource: "employees",
    action: "DELETE",
    description: "Delete employees",
  },
  {
    module: "employees",
    resource: "employees",
    action: "MANAGE",
    description: "Manage employees",
  },

  // ============================================================
  // ATTENDANCE
  // ============================================================
  {
    module: "attendance",
    resource: "attendance",
    action: "CREATE",
    description: "Create attendance records",
  },
  {
    module: "attendance",
    resource: "attendance",
    action: "READ",
    description: "View attendance",
  },
  {
    module: "attendance",
    resource: "attendance",
    action: "UPDATE",
    description: "Update attendance",
  },
  {
    module: "attendance",
    resource: "attendance",
    action: "DELETE",
    description: "Delete attendance",
  },
  {
    module: "attendance",
    resource: "attendance",
    action: "MANAGE",
    description: "Manage attendance",
  },

  // ============================================================
  // LEAVE
  // ============================================================
  {
    module: "leave",
    resource: "leave",
    action: "CREATE",
    description: "Create leave requests",
  },
  {
    module: "leave",
    resource: "leave",
    action: "READ",
    description: "View leave records",
  },
  {
    module: "leave",
    resource: "leave",
    action: "UPDATE",
    description: "Update leave records",
  },
  {
    module: "leave",
    resource: "leave",
    action: "DELETE",
    description: "Delete leave records",
  },
  {
    module: "leave",
    resource: "leave",
    action: "APPROVE",
    description: "Approve or reject leave requests",
  },

  // ============================================================
  // PAYROLL
  // ============================================================
  {
    module: "payroll",
    resource: "payroll",
    action: "CREATE",
    description: "Create payroll records",
  },
  {
    module: "payroll",
    resource: "payroll",
    action: "READ",
    description: "View payroll",
  },
  {
    module: "payroll",
    resource: "payroll",
    action: "UPDATE",
    description: "Update payroll",
  },
  {
    module: "payroll",
    resource: "payroll",
    action: "DELETE",
    description: "Delete payroll records",
  },
  {
    module: "payroll",
    resource: "payroll",
    action: "APPROVE",
    description: "Approve payroll",
  },
  {
    module: "payroll",
    resource: "payroll",
    action: "EXPORT",
    description: "Export payroll",
  },
  {
    module: "payroll",
    resource: "payroll",
    action: "MANAGE",
    description: "Manage payroll",
  },

  // ============================================================
  // WALLET
  // ============================================================
  {
    module: "wallet",
    resource: "wallet",
    action: "READ",
    description: "View wallet",
  },
  {
    module: "wallet",
    resource: "wallet",
    action: "MANAGE",
    description: "Manage wallet",
  },

  // ============================================================
  // PAYMENTS
  // ============================================================
  {
    module: "biometrics",
    resource: "biometrics",
    action: "CREATE",
    description: "Register employee biometric records",
  },
  {
    module: "biometrics",
    resource: "biometrics",
    action: "READ",
    description: "View employee biometric records",
  },
  {
    module: "biometrics",
    resource: "biometrics",
    action: "UPDATE",
    description: "Update employee biometric records",
  },
  {
    module: "biometrics",
    resource: "biometrics",
    action: "MANAGE",
    description: "Verify and revoke employee biometric records",
  },
  {
    module: "payments",
    resource: "payments",
    action: "CREATE",
    description: "Create payment transactions",
  },
  {
    module: "payments",
    resource: "payments",
    action: "READ",
    description: "View payment transactions",
  },
  {
    module: "payments",
    resource: "payments",
    action: "MANAGE",
    description: "Manage payment transactions",
  },
  { module: "scheduling", resource: "policies", action: "CREATE", description: "Create scheduling policies" },
  { module: "scheduling", resource: "policies", action: "READ", description: "View scheduling policies" },
  { module: "scheduling", resource: "policies", action: "UPDATE", description: "Update scheduling policies" },
  { module: "scheduling", resource: "generations", action: "CREATE", description: "Generate schedules" },
  { module: "scheduling", resource: "generations", action: "READ", description: "View generated schedules" },
  { module: "scheduling", resource: "generations", action: "APPROVE", description: "Approve generated schedules" },
  { module: "scheduling", resource: "generations", action: "MANAGE", description: "Publish generated schedules" },

  // ============================================================
  // PERMISSIONS REQUIRED BY EXISTING API ROUTES
  // Keep this catalogue aligned with the middleware checks in route files.
  // ============================================================
  { module: "dashboard", resource: "dashboard", action: "READ", description: "View dashboard overview" },
  { module: "employees", resource: "employee-profile", action: "READ", description: "View employee profile" },
  { module: "employees", resource: "employee-profile", action: "UPDATE", description: "Update employee profile" },
  { module: "self", resource: "self", action: "READ", description: "View own employee self-service information" },
  { module: "self", resource: "self", action: "UPDATE", description: "Update own personal profile and self-service records" },
  { module: "holidays", resource: "holiday", action: "CREATE", description: "Create company holidays" },
  { module: "holidays", resource: "holiday", action: "DELETE", description: "Delete company holidays" },
  { module: "holidays", resource: "holiday", action: "READ", description: "View company holidays" },
  { module: "holidays", resource: "holiday", action: "UPDATE", description: "Update company holidays" },
  { module: "leave", resource: "entitlements", action: "MANAGE", description: "Manage leave entitlements" },
  { module: "leave", resource: "entitlements", action: "READ", description: "View leave entitlements" },
  { module: "leave", resource: "reports", action: "READ", description: "View leave reports" },
  { module: "leave", resource: "requests", action: "APPROVE", description: "Approve or reject leave requests" },
  { module: "leave", resource: "requests", action: "CREATE", description: "Create leave requests" },
  { module: "leave", resource: "requests", action: "READ", description: "View leave requests" },
  { module: "leave", resource: "requests", action: "UPDATE", description: "Update leave requests" },
  { module: "leave", resource: "types", action: "CREATE", description: "Create leave types" },
  { module: "leave", resource: "types", action: "DELETE", description: "Delete leave types" },
  { module: "leave", resource: "types", action: "READ", description: "View leave types" },
  { module: "leave", resource: "types", action: "UPDATE", description: "Update leave types" },
  { module: "payroll", resource: "payslips", action: "READ", description: "View payslips" },
  { module: "payroll", resource: "runs", action: "APPROVE", description: "Approve payroll runs" },
  { module: "payroll", resource: "runs", action: "CREATE", description: "Create payroll runs" },
  { module: "payroll", resource: "runs", action: "DELETE", description: "Delete empty draft payroll runs" },
  { module: "payroll", resource: "runs", action: "READ", description: "View payroll runs" },
  { module: "payroll", resource: "runs", action: "UPDATE", description: "Update payroll runs" },
  { module: "payroll", resource: "salaries", action: "CREATE", description: "Create employee salary records" },
  { module: "payroll", resource: "salaries", action: "READ", description: "View employee salary assignments" },
  { module: "payroll", resource: "salaries", action: "UPDATE", description: "Update employee salary assignments" },
  { module: "payroll", resource: "salaries", action: "READ", description: "View employee salary assignments" },
  { module: "payroll", resource: "salaries", action: "UPDATE", description: "Update employee salary assignment status" },
  { module: "payroll", resource: "structures", action: "CREATE", description: "Create payroll structures" },
  { module: "payroll", resource: "structures", action: "DELETE", description: "Delete payroll structures" },
  { module: "payroll", resource: "structures", action: "READ", description: "View payroll structures" },
  { module: "payroll", resource: "structures", action: "UPDATE", description: "Update payroll structures" },
  { module: "rbac", resource: "roles", action: "MANAGE", description: "Manage roles and role permissions" },
  { module: "rbac", resource: "user-roles", action: "MANAGE", description: "Assign and remove user roles" },
  { module: "reports", resource: "reports", action: "EXPORT", description: "Export company reports" },
  { module: "reports", resource: "reports", action: "READ", description: "View company reports" },
  { module: "schedules", resource: "schedule", action: "CREATE", description: "Create schedules" },
  { module: "schedules", resource: "schedule", action: "DELETE", description: "Delete schedules" },
  { module: "schedules", resource: "schedule", action: "READ", description: "View schedules" },
  { module: "schedules", resource: "schedule", action: "UPDATE", description: "Update schedules" },
  { module: "shifts", resource: "shift", action: "CREATE", description: "Create shifts" },
  { module: "shifts", resource: "shift", action: "DELETE", description: "Delete shifts" },
  { module: "shifts", resource: "shift", action: "READ", description: "View shifts" },
  { module: "shifts", resource: "shift", action: "UPDATE", description: "Update shifts" },

  // ============================================================
  // INVENTORY / STORE
  // ============================================================
  ...["inventory","transactions","ledger","locations","suppliers"].flatMap((resource) => [
    { module: "inventory", resource, action: "CREATE", description: `Create ${resource}` },
    { module: "inventory", resource, action: "READ", description: `View ${resource}` },
    { module: "inventory", resource, action: "UPDATE", description: `Update ${resource}` },
    { module: "inventory", resource, action: "MANAGE", description: `Manage ${resource}` },
    ...(resource === "transactions" ? [{ module: "inventory", resource, action: "APPROVE", description: "Confirm or dispute inventory transactions" }] : []),
  ]),
];

const roleDefinitions = [
  {
    name: "SUPER_ADMIN",
    description: "System-wide administrator",
    scope: "SYSTEM",
    isSystem: true,
  },
  {
    name: "COMPANY_ADMIN",
    description: "Company administrator",
    scope: "COMPANY",
    isSystem: true,
  },
  {
    name: "HR_ADMIN",
    description: "Human resources administrator",
    scope: "COMPANY",
    isSystem: true,
  },
  {
    name: "FINANCE_ADMIN",
    description: "Finance and payroll administrator",
    scope: "COMPANY",
    isSystem: true,
  },
  {
    name: "EMPLOYEE",
    description: "Standard employee",
    scope: "COMPANY",
    isSystem: true,
  },
  {
    name: "STORE_KEEPER",
    description: "Inventory and store operations administrator",
    scope: "COMPANY",
    isSystem: true,
  },
];

const seed = async () => {
  console.log("🌱 Starting EMS database seed...");

  // ============================================================
  // 1. PERMISSIONS
  // ============================================================

  console.log("Creating permissions...");

  const permissionMap = new Map();

  for (const permission of permissions) {
    const createdPermission = await prisma.permission.upsert({
      where: {
        module_resource_action: {
          module: permission.module,
          resource: permission.resource,
          action: permission.action,
        },
      },
      update: {
        description: permission.description,
        isActive: true,
      },
      create: {
        module: permission.module,
        resource: permission.resource,
        action: permission.action,
        description: permission.description,
        isActive: true,
      },
    });

    const key = `${permission.module}:${permission.resource}:${permission.action}`;

    permissionMap.set(key, createdPermission);
  }

  console.log(`✅ ${permissionMap.size} permissions ready`);

  // ============================================================
  // 2. SYSTEM ROLES
  // ============================================================

  console.log("Creating system roles...");

  const roleMap = new Map();

  for (const roleDefinition of roleDefinitions) {
    const existingRole = await prisma.role.findFirst({
      where: {
        companyId: null,
        name: roleDefinition.name,
      },
    });

    let role;

    if (existingRole) {
      role = await prisma.role.update({
        where: {
          id: existingRole.id,
        },
        data: {
          description: roleDefinition.description,
          scope: roleDefinition.scope,
          isSystem: roleDefinition.isSystem,
          isActive: true,
        },
      });
    } else {
      role = await prisma.role.create({
        data: {
          name: roleDefinition.name,
          description: roleDefinition.description,
          scope: roleDefinition.scope,
          isSystem: roleDefinition.isSystem,
          isActive: true,
        },
      });
    }

    roleMap.set(role.name, role);
  }

  console.log(`✅ ${roleMap.size} system roles ready`);

  // ============================================================
  // 3. ROLE PERMISSIONS
  // ============================================================

  console.log("Assigning permissions...");

  const allPermissionIds = Array.from(permissionMap.values()).map(
    (permission) => permission.id
  );

  const hrPermissionKeys = permissions
    .filter((permission) =>
      [
        "users",
        "departments",
        "designations",
        "employees",
        "attendance",
        "leave",
        "audit",
        "dashboard",
        "scheduling",
        "schedules",
        "shifts",
        "holidays",
        "reports",
      ].includes(permission.module)
    )
    .map(
      (permission) =>
        `${permission.module}:${permission.resource}:${permission.action}`
    );

  const financePermissionKeys = permissions
    .filter((permission) =>
      ["payroll", "wallet", "payments", "dashboard", "reports", "audit"].includes(permission.module)
    )
    .map(
      (permission) =>
        `${permission.module}:${permission.resource}:${permission.action}`
    );

  const inventoryPermissionKeys = permissions
    .filter((permission) => permission.module === "inventory")
    .map((permission) => `${permission.module}:${permission.resource}:${permission.action}`);

  const employeePermissionKeys = permissions
    .filter((permission) =>
      (permission.module === "dashboard" && permission.resource === "dashboard" && permission.action === "READ") ||
      (permission.module === "self" && permission.resource === "self" && ["READ", "UPDATE"].includes(permission.action)) ||
      (permission.module === "inventory" && permission.resource === "transactions" && permission.action === "APPROVE")
    )
    .map((permission) => `${permission.module}:${permission.resource}:${permission.action}`);

  const isTenantPermission = (permission) =>
    !["system", "platform"].includes(String(permission.module).toLowerCase()) &&
    !(String(permission.module).toLowerCase() === "company" && String(permission.resource).toLowerCase() === "company" && ["CREATE", "DELETE"].includes(String(permission.action).toUpperCase()));

  const companyAdminPermissionKeys = permissions
    .filter(isTenantPermission)
    .map(
      (permission) =>
        `${permission.module}:${permission.resource}:${permission.action}`
    );

  const rolePermissionKeys = {
    SUPER_ADMIN: allPermissionIds,

    COMPANY_ADMIN: companyAdminPermissionKeys
      .map((key) => permissionMap.get(key)?.id)
      .filter(Boolean),

    HR_ADMIN: hrPermissionKeys
      .map((key) => permissionMap.get(key)?.id)
      .filter(Boolean),

    FINANCE_ADMIN: financePermissionKeys
      .map((key) => permissionMap.get(key)?.id)
      .filter(Boolean),

    EMPLOYEE: employeePermissionKeys
      .map((key) => permissionMap.get(key)?.id)
      .filter(Boolean),

    STORE_KEEPER: [
      ...inventoryPermissionKeys.map((key) => permissionMap.get(key)?.id).filter(Boolean),
      permissionMap.get("dashboard:dashboard:READ")?.id,
    ].filter(Boolean),
  };

  for (const [roleName, permissionIds] of Object.entries(rolePermissionKeys)) {
    const role = roleMap.get(roleName);

    if (!role) {
      throw new Error(`Role ${roleName} was not created`);
    }

    await prisma.rolePermission.deleteMany({
      where: {
        roleId: role.id,
        ...(permissionIds.length ? { permissionId: { notIn: permissionIds } } : {}),
      },
    });

    for (const permissionId of permissionIds) {
      await prisma.rolePermission.upsert({
        where: {
          roleId_permissionId: {
            roleId: role.id,
            permissionId,
          },
        },
        update: {},
        create: {
          roleId: role.id,
          permissionId,
        },
      });
    }
  }

  console.log("✅ Role permissions assigned");

  // Create initial published global templates only when a template is missing.
  // Re-running seed never overwrites Super Admin-published template versions.
  for (const roleName of ["COMPANY_ADMIN", "HR_ADMIN", "FINANCE_ADMIN", "EMPLOYEE", "STORE_KEEPER"]) {
    let template = await prisma.roleTemplate.findUnique({ where: { key: roleName }, include: { versions: true } });
    if (!template) {
      const role = roleMap.get(roleName);
      const permissionIds = [...new Set(rolePermissionKeys[roleName] ?? [])];
      template = await prisma.roleTemplate.create({
        data: {
          key: roleName,
          name: roleName,
          description: role?.description ?? roleName,
          versions: {
            create: {
              version: 1,
              status: "PUBLISHED",
              publishedAt: new Date(),
              description: role?.description ?? roleName,
              permissions: { create: permissionIds.map((permissionId) => ({ permissionId })) },
            },
          },
        },
        include: { versions: true },
      });
    } else if (!(template.versions ?? []).some((version) => version.status === "PUBLISHED")) {
      // An incomplete draft-only bootstrap can be repaired once; existing published versions are never changed.
      const role = roleMap.get(roleName);
      const latestVersion = Math.max(0, ...(template.versions ?? []).map((version) => version.version)) + 1;
      await prisma.roleTemplateVersion.create({
        data: {
          templateId: template.id,
          version: latestVersion,
          status: "PUBLISHED",
          publishedAt: new Date(),
          description: role?.description ?? roleName,
          permissions: { create: (rolePermissionKeys[roleName] ?? []).map((permissionId) => ({ permissionId })) },
        },
      });
    }
  }

  // Seed versioned industry templates from the same server-side permission catalog.
  // Existing published versions are preserved: re-running seed never overwrites platform changes.
  for (const definition of INDUSTRY_ROLE_TEMPLATES) {
    const key = String(definition.key).trim().toUpperCase().replace(/[^A-Z0-9_-]/g, "_");
    const definitionPermissionIds = [...new Set(
      Array.from(permissionMap.values())
        .filter((permission) => isTenantPermission(permission) && permissionMatchesRules(permission, definition.rules))
        .map((permission) => permission.id),
    )];
    let template = await prisma.roleTemplate.findUnique({ where: { key }, include: { versions: true } });
    if (!template) {
      await prisma.roleTemplate.create({
        data: {
          key,
          name: definition.name,
          description: definition.description,
          industry: definition.industry,
          versions: {
            create: {
              version: 1,
              status: "PUBLISHED",
              publishedAt: new Date(),
              description: "Initial built-in industry template",
              permissions: { create: definitionPermissionIds.map((permissionId) => ({ permissionId })) },
            },
          },
        },
      });
      continue;
    }
    if (!(template.versions ?? []).some((version) => version.status === "PUBLISHED")) {
      const latestVersion = Math.max(0, ...(template.versions ?? []).map((version) => version.version)) + 1;
      await prisma.roleTemplateVersion.create({
        data: {
          templateId: template.id,
          version: latestVersion,
          status: "PUBLISHED",
          publishedAt: new Date(),
          description: "Seed repair: first published industry template version",
          permissions: { create: definitionPermissionIds.map((permissionId) => ({ permissionId })) },
        },
      });
    }
  }

  // Backfill independent role snapshots for tenants created before this feature was deployed.
  const companiesForRoleSnapshots = await prisma.company.findMany({ select: { id: true } });
  for (const company of companiesForRoleSnapshots) {
    for (const roleName of ["COMPANY_ADMIN", "HR_ADMIN", "FINANCE_ADMIN", "EMPLOYEE", "STORE_KEEPER"]) {
      const exists = await prisma.role.findFirst({ where: { companyId: company.id, name: roleName } });
      if (exists) continue;
      const template = await prisma.roleTemplate.findUnique({
        where: { key: roleName },
        include: { versions: { where: { status: "PUBLISHED" }, orderBy: { version: "desc" }, take: 1, include: { permissions: true } } },
      });
      const version = template?.versions?.[0];
      if (!template || !version) continue;
      const role = await prisma.role.create({ data: {
        companyId: company.id, name: roleName, description: template.description ?? roleName,
        scope: "COMPANY", isSystem: false, isActive: true,
        sourceTemplateId: template.id, sourceTemplateVersion: version.version,
      } });
      if (version.permissions.length) await prisma.rolePermission.createMany({ data: version.permissions.map(({ permissionId }) => ({ roleId: role.id, permissionId })), skipDuplicates: true });
    }
  }
  // Re-home existing company users' assignments to their tenant-owned copies and remove shared-company-role assignments.
  await prisma.$executeRawUnsafe(`
    INSERT INTO "user_roles" ("userId", "roleId", "assignedAt")
    SELECT ur."userId", tenantRole.id, ur."assignedAt"
    FROM "user_roles" ur
    JOIN "roles" globalRole ON globalRole.id = ur."roleId" AND globalRole."companyId" IS NULL AND globalRole.scope = 'COMPANY'::"RoleScope" AND globalRole."isSystem" = true
    JOIN "users" u ON u.id = ur."userId" AND u."companyId" IS NOT NULL
    JOIN "roles" tenantRole ON tenantRole."companyId" = u."companyId" AND tenantRole.name = globalRole.name
    ON CONFLICT ("userId", "roleId") DO NOTHING
  `);
  await prisma.$executeRawUnsafe(`
    DELETE FROM "user_roles" ur USING "roles" globalRole, "users" u
    WHERE ur."roleId" = globalRole.id AND globalRole."companyId" IS NULL AND globalRole.scope = 'COMPANY'::"RoleScope" AND globalRole."isSystem" = true
    AND u.id = ur."userId" AND u."companyId" IS NOT NULL
    AND EXISTS (SELECT 1 FROM "roles" tenantRole WHERE tenantRole."companyId" = u."companyId" AND tenantRole.name = globalRole.name)
  `);

  // Optional platform administrator bootstrap. Configure both credentials together.
  const superAdminEmail = String(process.env.SUPER_ADMIN_EMAIL || "").trim().toLowerCase();
  const superAdminPassword = String(process.env.SUPER_ADMIN_PASSWORD || "");
  const resetExistingSuperAdminPassword =
    String(process.env.SUPER_ADMIN_RESET_PASSWORD || "").trim().toLowerCase() === "true";

  if (!superAdminEmail && !superAdminPassword) {
    console.warn(
      "ℹ️ Super Admin account bootstrap skipped: SUPER_ADMIN_EMAIL and SUPER_ADMIN_PASSWORD were not available to the seed process.",
    );
  } else if (!superAdminEmail || !superAdminPassword) {
    throw new Error(
      "Super Admin bootstrap requires both SUPER_ADMIN_EMAIL and SUPER_ADMIN_PASSWORD. Configure both Render environment variables.",
    );
  } else {
    const tenantAccount = await prisma.user.findFirst({
      where: { email: superAdminEmail, companyId: { not: null } },
      select: { id: true },
    });
    if (tenantAccount) {
      throw new Error(
        "SUPER_ADMIN_EMAIL is already used by a company account. Use a different email for the platform administrator.",
      );
    }

    const superAdminRole = roleMap.get("SUPER_ADMIN");
    let user = await prisma.user.findFirst({
      where: { email: superAdminEmail, companyId: null },
    });

    if (!user) {
      user = await prisma.user.create({
        data: {
          companyId: null,
          email: superAdminEmail,
          passwordHash: await bcrypt.hash(superAdminPassword, 12),
          firstName: "Platform",
          lastName: "Administrator",
          status: "ACTIVE",
          emailVerified: true,
          emailVerifiedAt: new Date(),
          failedLoginCount: 0,
          lockedUntil: null,
        },
      });
      console.log(`✅ Super Admin account created: ${superAdminEmail}`);
    } else if (resetExistingSuperAdminPassword) {
      user = await prisma.user.update({
        where: { id: user.id },
        data: {
          passwordHash: await bcrypt.hash(superAdminPassword, 12),
          status: "ACTIVE",
          emailVerified: true,
          emailVerifiedAt: user.emailVerifiedAt || new Date(),
          failedLoginCount: 0,
          lockedUntil: null,
        },
      });
      console.log(`✅ Super Admin password reset and account unlocked: ${superAdminEmail}`);
    } else {
      console.log(`ℹ️ Super Admin account already exists: ${superAdminEmail}; password unchanged.`);
    }

    await prisma.userRole.upsert({
      where: {
        userId_roleId: { userId: user.id, roleId: superAdminRole.id },
      },
      update: {},
      create: { userId: user.id, roleId: superAdminRole.id },
    });
    console.log(`✅ Super Admin role verified: ${superAdminEmail}`);
  }


  // ============================================================
  // 4. SYSTEM ADMIN
  // ============================================================
  //
  // We intentionally do NOT create a real production admin here.
  // Create one only when explicitly required through a controlled
  // bootstrap process.
  //
  // ============================================================

  console.log("🌱 EMS database seed completed successfully");
};

seed()
  .catch((error) => {
    console.error("❌ Database seed failed:");
    console.error(error);

    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
