import { z } from "zod";

export const saveCompanyPayoutBankAccountSchema = z.object({
  accountNumber: z.string().trim().regex(/^\d{10}$/, "Enter a valid 10-digit Nigerian account number."),
  accountName: z.string().trim().min(2).max(120),
  bankName: z.string().trim().min(2).max(120),
  providerBankCodes: z.object({
    MONNIFY: z.string().trim().regex(/^[A-Za-z0-9_-]{1,32}$/).optional(),
    PAYSTACK: z.string().trim().regex(/^[A-Za-z0-9_-]{1,32}$/).optional(),
    FLUTTERWAVE: z.string().trim().regex(/^[A-Za-z0-9_-]{1,32}$/).optional(),
  }).refine((value) => Object.values(value).some(Boolean), "At least one provider-specific bank code is required."),
});

export const payoutBankQuerySchema = z.object({ provider: z.enum(["MONNIFY", "PAYSTACK", "FLUTTERWAVE"]) });

const positiveAmount = z.union([z.string(), z.number()]).transform(Number)
  .refine((value) => Number.isFinite(value) && value > 0, "Amount must be greater than zero.")
  .refine((value) => Math.round(value * 100) === value * 100, "Amount must have no more than two decimal places.");

export const createWalletWithdrawalSchema = z.object({
  provider: z.enum(["MONNIFY", "PAYSTACK", "FLUTTERWAVE"]),
  amount: positiveAmount,
  idempotencyKey: z.string().trim().min(12).max(128),
  accountNumber: z.string().trim().regex(/^\d{10}$/).optional(),
  accountName: z.string().trim().min(2).max(120).optional(),
  bankName: z.string().trim().min(2).max(120).optional(),
  bankCode: z.string().trim().regex(/^[A-Za-z0-9_-]{1,32}$/).optional(),
  narration: z.string().trim().min(3).max(80).optional(),
  reason: z.string().trim().min(8).max(500),
});

export const walletWithdrawalListSchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
  status: z.enum(["PENDING_APPROVAL", "APPROVED", "AWAITING_AUTHORIZATION", "PROCESSING", "SUCCESSFUL", "FAILED", "REVERSED", "REJECTED", "REQUIRES_REVIEW"]).optional(),
  provider: z.enum(["MONNIFY", "PAYSTACK", "FLUTTERWAVE"]).optional(),
});

export const walletWithdrawalReviewSchema = z.object({ reason: z.string().trim().min(4).max(500).optional(), reviewNote: z.string().trim().max(500).optional() });
export const walletWithdrawalOtpSchema = z.object({ otp: z.string().trim().min(4).max(12) });

export const walletWithdrawalRejectSchema = z.object({ reason: z.string().trim().min(4).max(500) });
