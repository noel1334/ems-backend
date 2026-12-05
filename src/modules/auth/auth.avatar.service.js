import prisma from "../../config/database.js";
import AppError from "../../common/errors/AppError.js";
import { validateUploadedFileContent } from "../../middleware/upload.middleware.js";

const PHOTO_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

const isHttpUrl = (value) => typeof value === "string" && /^https?:\/\//i.test(value);
const normalizeStorageKey = (value) => {
    if (typeof value !== "string" || !value) return null;
    if (value.startsWith("supabase://")) return value.slice("supabase://".length);
    if (isHttpUrl(value)) return null;
    return value;
};

const findAvatarOwner = (userId) => prisma.user.findUnique({
    where: { id: userId },
    select: {
        id: true,
        companyId: true,
        employeeId: true,
        avatarUrl: true,
        employee: { select: { profilePhotoUrl: true, profilePhotoKey: true } },
    },
});

export const getMyAvatarService = async ({ userId, storage }) => {
    const user = await findAvatarOwner(userId);
    if (!user) throw new AppError("Authenticated user was not found", 404, "USER_NOT_FOUND");

    const rawValue = user.avatarUrl || user.employee?.profilePhotoKey || user.employee?.profilePhotoUrl || null;
    if (isHttpUrl(rawValue)) return { avatarUrl: rawValue };
    const storageKey = normalizeStorageKey(rawValue);
    return { avatarUrl: storageKey ? await storage.signedUrl(storageKey) : null };
};

export const updateMyAvatarService = async ({ userId, file, storage }) => {
    if (!file) throw new AppError("Choose a profile photo first", 400, "FILE_REQUIRED");
    if (!PHOTO_TYPES.has(file.mimetype)) {
        throw new AppError("Profile photos must be JPG, PNG or WEBP images", 415, "UNSUPPORTED_PROFILE_PHOTO_TYPE");
    }
    if (!validateUploadedFileContent(file)) {
        throw new AppError("Uploaded file content does not match its declared type", 400, "INVALID_FILE_CONTENT");
    }

    const user = await findAvatarOwner(userId);
    if (!user) throw new AppError("Authenticated user was not found", 404, "USER_NOT_FOUND");

    // The owner ID is always derived from the authenticated account, never the request body.
    const companyId = user.companyId || "platform";
    const ownerId = user.employeeId || user.id;
    const uploaded = await storage.upload(file, { companyId, employeeId: ownerId, category: "profile-photo" });
    const previousKey = normalizeStorageKey(user.avatarUrl || user.employee?.profilePhotoKey || user.employee?.profilePhotoUrl);

    try {
        await prisma.$transaction(async (tx) => {
            await tx.user.update({ where: { id: user.id }, data: { avatarUrl: uploaded.storageKey } });
            if (user.employeeId && user.companyId) {
                await tx.employee.updateMany({
                    where: { id: user.employeeId, companyId: user.companyId },
                    data: { profilePhotoUrl: uploaded.fileUrl, profilePhotoKey: uploaded.storageKey },
                });
            }
        });
    } catch (error) {
        try { await storage.delete(uploaded.storageKey); } catch { /* Preserve database error. */ }
        throw error;
    }

    if (previousKey && previousKey !== uploaded.storageKey) {
        try { await storage.delete(previousKey); } catch { /* New avatar is active; old-object cleanup can be retried later. */ }
    }

    return { avatarUrl: await storage.signedUrl(uploaded.storageKey), storageKey: uploaded.storageKey };
};
