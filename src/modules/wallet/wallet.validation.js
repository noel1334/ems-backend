import { z } from "zod";

const positiveAmount = z
  .union([z.string(), z.number()])
  .transform((value) => Number(value))
  .refine((value) => Number.isFinite(value), {
    message: "Amount must be a valid number.",
  })
  .refine((value) => value > 0, {
    message: "Amount must be greater than zero.",
  })
  .refine((value) => value <= 9999999999999999.99, {
    message: "Amount exceeds the supported wallet limit.",
  });

export const creditWalletSchema = z.object({
  amount: positiveAmount,

  description: z.string().trim().max(500).optional(),

  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const debitWalletSchema = z.object({
  amount: positiveAmount,

  description: z.string().trim().max(500).optional(),

  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const walletTransactionQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),

  limit: z.coerce.number().int().positive().max(100).default(20),

  type: z.enum(["CREDIT", "DEBIT", "REFUND", "ADJUSTMENT"]).optional(),

  account: z.enum(["GENERAL", "PAYSTACK", "MONNIFY"]).optional(),

  status: z.enum(["PENDING", "COMPLETED", "FAILED", "REVERSED"]).optional(),

  search: z.string().trim().max(100).optional(),

  startDate: z.string().datetime().optional(),

  endDate: z.string().refine((value) => !Number.isNaN(Date.parse(value)), "End date must be a valid date.").optional(),
}).refine((value) => !value.startDate || !value.endDate || new Date(value.startDate) <= new Date(value.endDate), {
  message: "End date must be on or after start date.",
  path: ["endDate"],
});

export const walletAdjustmentSchema = z.object({
  amount: positiveAmount,
  account: z.literal("GENERAL").default("GENERAL"),
  direction: z.enum(["CREDIT", "DEBIT"]),
  reason: z.string().trim().min(8, "Provide a clear reason with at least 8 characters.").max(500),
  idempotencyKey: z.string().trim().min(8).max(128).optional(),
});

export const walletAdjustmentListQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
  status: z.enum(["PENDING", "APPROVED", "REJECTED"]).optional(),
});

export const walletAdjustmentReviewSchema = z.object({
  reviewNote: z.string().trim().min(4).max(500).optional(),
  reason: z.string().trim().min(4).max(500).optional(),
});

export const validateWalletBody = (schema) => {
  return (req, res, next) => {
    const result = schema.safeParse(req.body);

    if (!result.success) {
      return res.status(400).json({
        success: false,
        message: "Validation failed.",
        errors: result.error.flatten(),
      });
    }

    req.body = result.data;

    next();
  };
};

export const validateWalletQuery = (schema) => {
  return (req, res, next) => {
    const result = schema.safeParse(req.query);

    if (!result.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid query parameters.",
        errors: result.error.flatten(),
      });
    }

    // Express 5 exposes req.query through a getter; keep validated values on a dedicated property.
    req.validatedQuery = result.data;

    next();
  };
};
