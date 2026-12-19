-- Keep every tenant's built-in EMPLOYEE role least-privilege and self-scoped.
-- The user-service delegation exception is limited to this fixed role because
-- these grants are consumed by employee-owned /me endpoints, not admin APIs.
BEGIN;

INSERT INTO "permissions" ("id", "module", "resource", "action", "description", "isActive", "createdAt", "updatedAt")
VALUES
  (gen_random_uuid()::text, 'self', 'self', 'READ', 'View own employee self-service information', true, NOW(), NOW()),
  (gen_random_uuid()::text, 'self', 'self', 'UPDATE', 'Update own personal profile and self-service records', true, NOW(), NOW())
ON CONFLICT ("module", "resource", "action") DO UPDATE
SET "isActive" = true, "updatedAt" = NOW();

-- Remove company-wide access from all tenant EMPLOYEE role snapshots.
DELETE FROM "role_permissions" rp
USING "roles" r, "permissions" p
WHERE rp."roleId" = r."id"
  AND rp."permissionId" = p."id"
  AND r."companyId" IS NOT NULL
  AND r."scope" = 'COMPANY'::"RoleScope"
  AND r."name" = 'EMPLOYEE'
  AND (
    p."module" = 'employees'
    OR p."module" IN ('attendance', 'leave', 'payroll', 'wallet', 'payments')
    OR (p."module" = 'inventory' AND NOT (p."resource" = 'transactions' AND p."action" = 'APPROVE'))
  );

-- Employee's self-service grants are intentionally role-specific.
INSERT INTO "role_permissions" ("roleId", "permissionId", "assignedAt")
SELECT r."id", p."id", NOW()
FROM "roles" r
JOIN "permissions" p ON (
  (p."module" = 'self' AND p."resource" = 'self' AND p."action" IN ('READ', 'UPDATE'))
  OR (p."module" = 'dashboard' AND p."resource" = 'dashboard' AND p."action" = 'READ')
  OR (p."module" = 'inventory' AND p."resource" = 'transactions' AND p."action" = 'APPROVE')
)
WHERE r."companyId" IS NOT NULL
  AND r."scope" = 'COMPANY'::"RoleScope"
  AND r."name" = 'EMPLOYEE'
  AND r."isActive" = true
  AND p."isActive" = true
ON CONFLICT ("roleId", "permissionId") DO NOTHING;

COMMIT;
