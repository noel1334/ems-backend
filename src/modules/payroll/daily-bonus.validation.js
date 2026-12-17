import { z } from "zod";
const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date must use YYYY-MM-DD.");
export const dailyBonusSettingsSchema = z.object({
  enabled: z.boolean(),
  mode: z.enum(["MANUAL", "ATTENDANCE_RATE"]),
  dailyRate: z.coerce.number().min(0).max(1000000000),
  requiresApproval: z.boolean(),
  isTaxable: z.boolean(),
  isPensionable: z.boolean(),
}).superRefine((value, ctx) => {
  if (value.enabled && value.mode === "ATTENDANCE_RATE" && value.dailyRate <= 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["dailyRate"], message: "Daily rate must be greater than zero in attendance-rate mode." });
  }
});
export const dailyBonusCreateSchema = z.object({
  employeeId: z.string().uuid(),
  bonusDate: dateOnly,
  amount: z.coerce.number().positive().max(1000000000),
  description: z.string().trim().max(300).optional(),
});
export const dailyBonusListSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  status: z.enum(["PENDING", "APPROVED", "REJECTED", "PAID"]).optional(),
  employeeId: z.string().uuid().optional(),
  from: dateOnly.optional(),
  to: dateOnly.optional(),
}).superRefine((value, ctx) => {
  if (value.from && value.to && value.to < value.from) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["to"], message: "End date cannot be before start date." });
});
export const dailyBonusRejectSchema = z.object({ reason: z.string().trim().min(4).max(300) });


export const dailyBonusCatalogSchema = z.object({
  name: z.string().trim().min(2).max(100),
  description: z.string().trim().max(300).optional(),
  category: z.string().trim().min(2).max(50).default("GENERAL"),
  defaultAmount: z.coerce.number().positive().max(1000000000),
  maximumAmount: z.coerce.number().positive().max(1000000000).nullable().optional(),
  isTaxable: z.boolean().default(true),
  isPensionable: z.boolean().default(false),
});
export const dailyBonusCatalogUpdateSchema = dailyBonusCatalogSchema.partial().extend({ isActive: z.boolean().optional() });
export const dailyBonusBatchSchema = z.object({
  catalogId: z.string().uuid(), bonusDate: dateOnly,
  amount: z.coerce.number().positive().max(1000000000).optional(),
  description: z.string().trim().max(300).optional(),
  entries: z.array(z.object({ employeeId: z.string().uuid(), amount: z.coerce.number().positive().max(1000000000).optional() })).min(1).max(500),
});
export const dailyBonusUpdateSchema = z.object({
  bonusDate: dateOnly.optional(), amount: z.coerce.number().positive().max(1000000000).optional(),
  description: z.string().trim().max(300).optional(),
}).refine((value) => Object.keys(value).length > 0, "Provide at least one field to update.");
