import { z } from "zod";

export const updateMyProfileSchema = z.object({
  phone: z.string().trim().max(30).nullable().optional(),
  gender: z.enum(["MALE", "FEMALE", "OTHER"]).nullable().optional(),
  dateOfBirth: z.coerce.date().nullable().optional(),
  maritalStatus: z.enum(["SINGLE", "MARRIED", "DIVORCED", "WIDOWED", "SEPARATED"]).nullable().optional(),
  address: z.string().trim().max(255).nullable().optional(),
  city: z.string().trim().max(100).nullable().optional(),
  state: z.string().trim().max(100).nullable().optional(),
  country: z.string().trim().min(2).max(100).optional(),
}).refine((data) => Object.keys(data).length > 0, { message: "At least one supported field is required" });
