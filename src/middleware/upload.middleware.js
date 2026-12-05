import multer from "multer";
import path from "node:path";
import { env } from "../config/env.js";
import AppError from "../common/errors/AppError.js";

const allowedMimeTypes = new Set([
    "image/jpeg",
    "image/png",
    "image/webp",
    "application/pdf",
    "application/msword",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
]);

const extensionMimeTypes = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
    ".pdf": "application/pdf",
    ".doc": "application/msword",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
};

const fileFilter = (req, file, callback) => {
    const declaredMime = String(file.mimetype || "").toLowerCase();
    const extensionMime = extensionMimeTypes[path.extname(file.originalname || "").toLowerCase()];
    const resolvedMime = allowedMimeTypes.has(declaredMime)
        ? declaredMime
        : (declaredMime === "application/octet-stream" || !declaredMime ? extensionMime : null);

    if (!resolvedMime || !allowedMimeTypes.has(resolvedMime)) {
        return callback(new AppError(
            "Unsupported file type. Upload a PDF, DOC, DOCX, JPG, PNG or WEBP file.",
            415,
            "UNSUPPORTED_FILE_TYPE"
        ), false);
    }

    // Some mobile browsers provide an empty or generic MIME type. The file
    // signature is checked after buffering, so this is only a safe hint.
    file.mimetype = resolvedMime;
    return callback(null, true);
};

export const uploadSingle = (fieldName) => multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: env.MAX_FILE_SIZE },
    fileFilter
}).single(fieldName);

export const validateUploadedFileContent = (file) => {
    if (!file?.buffer || file.buffer.length === 0) return false;
    const b = file.buffer;

    if (file.mimetype === "image/jpeg") {
        return b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
    }
    if (file.mimetype === "image/png") {
        return b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    }
    if (file.mimetype === "application/pdf") {
        return b.subarray(0, 5).toString("ascii") === "%PDF-";
    }
    if (file.mimetype === "image/webp") {
        return b.length >= 12 && b.subarray(0, 4).toString("ascii") === "RIFF" && b.subarray(8, 12).toString("ascii") === "WEBP";
    }
    if (file.mimetype === "application/msword") {
        // Legacy .doc files use the Microsoft Compound File Binary signature.
        return b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
    }
    if (file.mimetype === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") {
        // DOCX is a ZIP package; require its package and Word document entries.
        return b.length >= 4
            && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04
            && b.includes(Buffer.from("[Content_Types].xml"))
            && b.includes(Buffer.from("word/document.xml"));
    }
    return false;
};
