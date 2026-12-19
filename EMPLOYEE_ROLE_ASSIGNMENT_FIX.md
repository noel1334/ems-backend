# Employee role assignment fix

The company user service previously required an administrator to personally hold every permission granted by a selected role. The built-in EMPLOYEE role intentionally contains self-service permissions that administrators do not need, so assigning this fixed role was incorrectly rejected.

The fix permits assignment only for the active `EMPLOYEE` role scoped to the same company. Every other role continues to require strict permission delegation. The existing tenant-role lookup, platform-role rejection, reserved role names, and employee-owned `/me` endpoint authorization remain in force.

The migration hardens existing tenant EMPLOYEE snapshots by removing company-wide employee/attendance/leave/payroll/wallet/payment permissions and retaining only the intended self-service, dashboard, and employee inventory-confirmation grants.

Run `npm test -- tests/unit/rbac-policy.test.js` and deploy normally; Render's existing Prisma deploy step applies the migration.
