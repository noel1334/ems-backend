import { describe, expect, it } from "vitest";
import { salaryDeductionBatchSchema } from "../../src/modules/payroll/salary-deduction.validation.js";

const employeeA = "11111111-1111-4111-8111-111111111111";
const employeeB = "22222222-2222-4222-8222-222222222222";
const valid = { deductionDate: "2026-12-24", amount: 5000, reason: "Authorised recovery supported by the documented investigation.", category: "DAMAGE", entries: [{ employeeId: employeeA }, { employeeId: employeeB }] };

describe("salary deduction batch validation", () => {
  it("accepts a multi-employee batch with a shared amount and reason", () => {
    const result = salaryDeductionBatchSchema.safeParse(valid);
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.entries).toHaveLength(2);
  });

  it("accepts an employee-specific amount override", () => {
    const result = salaryDeductionBatchSchema.safeParse({ ...valid, entries: [{ employeeId: employeeA, amount: 2500 }] });
    expect(result.success).toBe(true);
  });

  it("rejects an empty batch", () => {
    expect(salaryDeductionBatchSchema.safeParse({ ...valid, entries: [] }).success).toBe(false);
  });

  it("rejects a missing or too-short reason", () => {
    expect(salaryDeductionBatchSchema.safeParse({ ...valid, reason: "Bad" }).success).toBe(false);
  });

  it("rejects invalid employee identifiers", () => {
    expect(salaryDeductionBatchSchema.safeParse({ ...valid, entries: [{ employeeId: "not-a-uuid" }] }).success).toBe(false);
  });
});
