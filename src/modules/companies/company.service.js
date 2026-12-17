import { AppError } from "../../common/errors/AppError.js";
import { storageProvider } from "../../common/storage/storage.service.js";
import { validateUploadedFileContent } from "../../middleware/upload.middleware.js";
import {
  createCompany,
  findCompanyByEmail,
  findCompanyById,
  findCompanyBySlug,
  updateCompany,
} from "./company.repository.js";

export const createCompanyService = async (data) => {
  const normalizedEmail = data.email.toLowerCase();

  const existingSlug = await findCompanyBySlug(data.slug);

  if (existingSlug) {
    throw new AppError("A company with this slug already exists", 409, {
      code: "COMPANY_SLUG_EXISTS",
    });
  }

  const existingEmail = await findCompanyByEmail(normalizedEmail);

  if (existingEmail) {
    throw new AppError("A company with this email already exists", 409, {
      code: "COMPANY_EMAIL_EXISTS",
    });
  }

  return createCompany({
    ...data,
    email: normalizedEmail,
  });
};

const withCompanyLogoUrl = async (company) => {
  if (!company) return company;
  const logoUrl = company.logoStorageKey && typeof storageProvider.signedUrl === "function"
    ? await storageProvider.signedUrl(company.logoStorageKey, 86400)
    : null;
  return { ...company, logoUrl };
};

export const getCompanyService = async (companyId) => {
  const company = await findCompanyById(companyId);

  if (!company) {
    throw new AppError("Company not found", 404, {
      code: "COMPANY_NOT_FOUND",
    });
  }

  return withCompanyLogoUrl(company);
};

export const updateCompanyService = async (companyId, data) => {
  const company = await findCompanyById(companyId);

  if (!company) {
    throw new AppError("Company not found", 404, {
      code: "COMPANY_NOT_FOUND",
    });
  }

  if (data.email) {
    const email = data.email.toLowerCase();

    const existingCompany = await findCompanyByEmail(email);

    if (existingCompany && existingCompany.id !== companyId) {
      throw new AppError("Another company is already using this email", 409, {
        code: "COMPANY_EMAIL_EXISTS",
      });
    }

    data.email = email;
  }

  const updated = await updateCompany(companyId, data);
  return withCompanyLogoUrl(updated);
};

const COMPANY_LOGO_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

export const uploadCompanyLogoService = async (companyId, file) => {
  if (!file) throw new AppError("Choose a company logo first", 400, { code: "FILE_REQUIRED" });
  if (!COMPANY_LOGO_TYPES.has(file.mimetype)) {
    throw new AppError("Company logos must be JPG, PNG or WEBP images", 415, { code: "UNSUPPORTED_COMPANY_LOGO_TYPE" });
  }
  if (file.size > 2 * 1024 * 1024) {
    throw new AppError("Company logo must not exceed 2 MB", 413, { code: "COMPANY_LOGO_TOO_LARGE" });
  }
  if (!validateUploadedFileContent(file)) {
    throw new AppError("Uploaded logo content does not match its declared image type", 400, { code: "INVALID_FILE_CONTENT" });
  }

  const company = await findCompanyById(companyId);
  if (!company) throw new AppError("Company not found", 404, { code: "COMPANY_NOT_FOUND" });

  // The company ID always comes from the authenticated tenant context, never from the upload request.
  const uploaded = await storageProvider.upload(file, { companyId, category: "company-logo" });
  let updated;
  try {
    updated = await updateCompany(companyId, { logoStorageKey: uploaded.storageKey });
  } catch (error) {
    try { await storageProvider.delete(uploaded.storageKey); } catch { /* Preserve the database error. */ }
    throw error;
  }
  if (company.logoStorageKey && company.logoStorageKey !== uploaded.storageKey) {
    try { await storageProvider.delete(company.logoStorageKey); } catch { /* Keep the newly saved logo; stale object cleanup can be retried. */ }
  }
  return withCompanyLogoUrl(updated);
};

export const removeCompanyLogoService = async (companyId) => {
  const company = await findCompanyById(companyId);
  if (!company) throw new AppError("Company not found", 404, { code: "COMPANY_NOT_FOUND" });
  const updated = await updateCompany(companyId, { logoStorageKey: null });
  if (company.logoStorageKey) {
    try { await storageProvider.delete(company.logoStorageKey); } catch { /* Database no longer references the old logo. */ }
  }
  return withCompanyLogoUrl(updated);
};
