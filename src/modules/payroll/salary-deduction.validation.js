import { z } from "zod";
const dateOnly=z.string().regex(/^\d{4}-\d{2}-\d{2}$/,"Date must use YYYY-MM-DD.");
export const salaryDeductionCreateSchema=z.object({ employeeId:z.string().uuid(), deductionDate:dateOnly, amount:z.coerce.number().positive().max(1000000000), reason:z.string().trim().min(10).max(1000), category:z.enum(["DAMAGE","LOSS","ADVANCE_RECOVERY","OVERPAYMENT_RECOVERY","COURT_ORDER","OTHER"]).default("OTHER"), reference:z.string().trim().max(120).optional() });
export const salaryDeductionListSchema=z.object({ page:z.coerce.number().int().min(1).default(1), limit:z.coerce.number().int().min(1).max(100).default(25), status:z.enum(["PENDING","APPROVED","REJECTED","APPLIED"]).optional(), employeeId:z.string().uuid().optional(), from:dateOnly.optional(), to:dateOnly.optional() });
export const salaryDeductionRejectSchema=z.object({reason:z.string().trim().min(4).max(500)});

export const salaryDeductionBatchSchema=z.object({
 deductionDate:dateOnly, amount:z.coerce.number().positive().max(1000000000),
 reason:z.string().trim().min(10).max(1000),
 category:z.enum(["DAMAGE","LOSS","ADVANCE_RECOVERY","OVERPAYMENT_RECOVERY","COURT_ORDER","OTHER"]).default("OTHER"),
 reference:z.string().trim().max(120).optional(),
 entries:z.array(z.object({employeeId:z.string().uuid(),amount:z.coerce.number().positive().max(1000000000).optional()})).min(1).max(500),
});
