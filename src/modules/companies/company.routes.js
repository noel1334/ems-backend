import { Router } from "express";
import { authMiddleware } from "../../middleware/auth.middleware.js";
import { tenantMiddleware } from "../../middleware/tenant.middleware.js";
import { requireSuperAdmin } from "../../middleware/super-admin.middleware.js";
import { createCompany, getCompany, updateCompany, uploadCompanyLogo, removeCompanyLogo } from "./company.controller.js";
import { uploadSingle } from "../../middleware/upload.middleware.js";
import prisma from "../../config/database.js";
import { isTenantAssignablePermission } from "../rbac/rbac.policy.js";
import { AppError } from "../../common/errors/AppError.js";

const requireCompanyBrandingManager = async (req, res, next) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user.userId },
      select: {
        companyId: true,
        roles: {
          where: { role: { isActive: true } },
          include: { role: { include: { permissions: { include: { permission: true } } } } },
        },
      },
    });
    if (!user || user.companyId !== req.tenant.id) {
      throw new AppError("Company access denied", 403, "TENANT_ACCESS_DENIED");
    }
    const roles = user.roles.map(({ role }) => role);
    const isCompanyAdmin = roles.some((role) => role.name === "COMPANY_ADMIN" && role.scope === "COMPANY" && role.companyId === req.tenant.id);
    const hasUpdatePermission = roles.some((role) =>
      role.scope === "COMPANY" && role.companyId === req.tenant.id &&
      role.permissions.some(({ permission }) =>
        permission.module === "company" && permission.resource === "company" &&
        permission.action === "UPDATE" && isTenantAssignablePermission(permission)
      )
    );
    if (!isCompanyAdmin && !hasUpdatePermission) {
      throw new AppError("Permission denied: company.company.UPDATE", 403, "PERMISSION_DENIED");
    }
    return next();
  } catch (error) { return next(error); }
};

const router = Router();

// Tenant creation is a platform operation. Normal company users cannot create tenants.
router.post("/", authMiddleware, requireSuperAdmin, createCompany);
router.get("/me", authMiddleware, tenantMiddleware, getCompany);
router.patch("/me", authMiddleware, tenantMiddleware, updateCompany);
router.post("/me/logo", authMiddleware, tenantMiddleware, requireCompanyBrandingManager, uploadSingle("logo"), uploadCompanyLogo);
router.delete("/me/logo", authMiddleware, tenantMiddleware, requireCompanyBrandingManager, removeCompanyLogo);

export default router;
