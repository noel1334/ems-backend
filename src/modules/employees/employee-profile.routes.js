import { Router } from "express";

import {
    addBankAccount,
    listBankAccounts,
    updateBankAccount,
    deleteBankAccount,
    addEducation,
    listEducation,
    updateEducation,
    deleteEducation,
    addExperience,
    listExperience,
    updateExperience,
    deleteExperience,
    listDocuments,
    getDocumentUrl,
    uploadDocument,
    deleteDocument,
    getProfilePhotoUrl,
    updateProfilePhoto
} from "./employee-profile.controller.js";

import { authMiddleware } from "../../middleware/auth.middleware.js";
import { tenantMiddleware } from "../../middleware/tenant.middleware.js";
import { requireEmployeeProfilePermission } from "../../middleware/permission.middleware.js";
import { uploadSingle } from "../../middleware/upload.middleware.js";
import asyncHandler from "../../common/utils/asyncHandler.js";
import { listBanks as listMonnifyBanks, resolveMonnifyAccount } from "../payments/monnify/monnify.service.js";

const router = Router();

router.use(
    authMiddleware,
    tenantMiddleware
);

// Company-specific Monnify directory and Name Enquiry used by employee bank details.
router.get(
    "/bank-directory/monnify",
    requireEmployeeProfilePermission("READ"),
    asyncHandler(async (req, res) => {
        const data = await listMonnifyBanks(req.tenant.id);
        return res.status(200).json({ success: true, message: "Monnify bank directory loaded", data });
    })
);

router.post(
    "/bank-directory/monnify/resolve",
    requireEmployeeProfilePermission("UPDATE"),
    asyncHandler(async (req, res) => {
        const data = await resolveMonnifyAccount(req.tenant.id, req.body?.accountNumber, req.body?.bankCode, req.body?.bankName);
        return res.status(200).json({ success: true, message: "Monnify account verified", data });
    })
);


router.post(
    "/:id/bank-accounts",
    requireEmployeeProfilePermission("UPDATE"),
    addBankAccount
);

router.get(
    "/:id/bank-accounts",
    requireEmployeeProfilePermission("READ"),
    listBankAccounts
);

router.patch(
    "/:id/bank-accounts/:accountId",
    requireEmployeeProfilePermission("UPDATE"),
    updateBankAccount
);

router.delete(
    "/:id/bank-accounts/:accountId",
    requireEmployeeProfilePermission("UPDATE"),
    deleteBankAccount
);

router.post(
    "/:id/education",
    requireEmployeeProfilePermission("UPDATE"),
    addEducation
);

router.get(
    "/:id/education",
    requireEmployeeProfilePermission("READ"),
    listEducation
);

router.patch(
    "/:id/education/:educationId",
    requireEmployeeProfilePermission("UPDATE"),
    updateEducation
);

router.delete(
    "/:id/education/:educationId",
    requireEmployeeProfilePermission("UPDATE"),
    deleteEducation
);

router.post(
    "/:id/experience",
    requireEmployeeProfilePermission("UPDATE"),
    addExperience
);

router.get(
    "/:id/experience",
    requireEmployeeProfilePermission("READ"),
    listExperience
);

router.patch(
    "/:id/experience/:experienceId",
    requireEmployeeProfilePermission("UPDATE"),
    updateExperience
);

router.delete(
    "/:id/experience/:experienceId",
    requireEmployeeProfilePermission("UPDATE"),
    deleteExperience
);

router.get(
    "/:id/documents",
    requireEmployeeProfilePermission("READ"),
    listDocuments
);

router.get(
    "/:id/documents/:documentId/url",
    requireEmployeeProfilePermission("READ"),
    getDocumentUrl
);

router.post(
    "/:id/documents",
    requireEmployeeProfilePermission("UPDATE"),
    uploadSingle("document"),
    uploadDocument
);

router.delete(
    "/:id/documents/:documentId",
    requireEmployeeProfilePermission("UPDATE"),
    deleteDocument
);

router.get(
    "/:id/profile-photo/url",
    requireEmployeeProfilePermission("READ"),
    getProfilePhotoUrl
);

router.post(
    "/:id/profile-photo",
    requireEmployeeProfilePermission("UPDATE"),
    uploadSingle("photo"),
    updateProfilePhoto
);

export default router;