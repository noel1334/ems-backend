-- Employee self-service permissions. Keep company EMPLOYEE role snapshots
-- self-scoped and publish a corrected version for future tenant role creation.
BEGIN;

INSERT INTO "permissions" ("id", "module", "resource", "action", "description", "isActive", "createdAt", "updatedAt")
VALUES
  (gen_random_uuid()::text, 'self', 'self', 'READ', 'View own employee self-service information', true, NOW(), NOW()),
  (gen_random_uuid()::text, 'self', 'self', 'UPDATE', 'Update own personal profile and self-service records', true, NOW(), NOW())
ON CONFLICT ("module", "resource", "action") DO UPDATE
SET "isActive" = true, "updatedAt" = NOW();

-- Grant self-service to both system and company-scoped Employee role records.
INSERT INTO "role_permissions" ("roleId", "permissionId", "assignedAt")
SELECT r."id", p."id", NOW()
FROM "roles" r
JOIN "permissions" p ON p."module" = 'self' AND p."resource" = 'self' AND p."action" IN ('READ', 'UPDATE')
WHERE r."name" = 'EMPLOYEE' AND r."isActive" = true
ON CONFLICT ("roleId", "permissionId") DO NOTHING;

-- Remove broad company-wide permissions from ordinary EMPLOYEE role snapshots.
-- Their attendance, leave, payroll, and profile operations go through /me or
-- owner-scoped employee profile endpoints instead of company-wide APIs.
DELETE FROM "role_permissions" rp
USING "roles" r, "permissions" p
WHERE rp."roleId" = r."id" AND rp."permissionId" = p."id"
  AND r."name" = 'EMPLOYEE'
  AND (
    p."module" = 'employees'
    OR p."module" IN ('attendance', 'leave', 'payroll', 'wallet', 'payments')
    OR (p."module" = 'inventory' AND NOT (p."resource" = 'transactions' AND p."action" = 'APPROVE'))
  );

-- Employee confirmation is deliberately limited to their own transaction by
-- the /inventory/me/transactions endpoint and transaction ownership check.
INSERT INTO "role_permissions" ("roleId", "permissionId", "assignedAt")
SELECT r."id", p."id", NOW()
FROM "roles" r
JOIN "permissions" p ON p."module" = 'inventory' AND p."resource" = 'transactions' AND p."action" = 'APPROVE' AND p."isActive" = true
WHERE r."name" = 'EMPLOYEE' AND r."isActive" = true
ON CONFLICT ("roleId", "permissionId") DO NOTHING;

-- Publish a new platform-owned EMPLOYEE template version, preserving history.
DO $$
DECLARE
  template_id text;
  next_version integer;
  new_version_id text;
BEGIN
  SELECT "id" INTO template_id FROM "role_templates" WHERE "key" = 'EMPLOYEE' AND "isActive" = true;
  IF template_id IS NOT NULL THEN
    SELECT COALESCE(MAX("version"), 0) + 1 INTO next_version
    FROM "role_template_versions" WHERE "templateId" = template_id;
    UPDATE "role_template_versions"
      SET "status" = 'SUPERSEDED'
      WHERE "templateId" = template_id AND "status" = 'PUBLISHED';
    new_version_id := gen_random_uuid()::text;
    INSERT INTO "role_template_versions" ("id", "templateId", "version", "description", "status", "createdById", "publishedAt", "createdAt")
    VALUES (new_version_id, template_id, next_version, 'Employee self-service only; company-wide records remain restricted', 'PUBLISHED', NULL, NOW(), NOW());

    INSERT INTO "role_template_version_permissions" ("versionId", "permissionId")
    SELECT new_version_id, p."id"
    FROM "permissions" p
    WHERE (p."module" = 'dashboard' AND p."resource" = 'dashboard' AND p."action" = 'READ')
       OR (p."module" = 'self' AND p."resource" = 'self' AND p."action" IN ('READ', 'UPDATE'))
       OR (p."module" = 'inventory' AND p."resource" = 'transactions' AND p."action" = 'APPROVE')
    ON CONFLICT ("versionId", "permissionId") DO NOTHING;
  END IF;
END $$;

COMMIT;
