import { describe, expect, it } from "vitest";
import { mergeProviderBankLists, normalizeBankName } from "../../src/modules/payments/bank-directory.utils.js";

describe("provider bank directory normalisation", () => {
  it("recognises OPay and Moniepoint naming variants", () => {
    expect(normalizeBankName("OPay Digital Services")).toBe("opay");
    expect(normalizeBankName("OPay")).toBe("opay");
    expect(normalizeBankName("Moniepoint Microfinance Bank")).toBe("moniepoint");
    expect(normalizeBankName("Moniepoint")).toBe("moniepoint");
  });

  it("merges the same institution once while keeping provider codes separate", () => {
    const result = mergeProviderBankLists(
      [{ name: "OPay Digital Services", code: "paystack-opay" }, { name: "OPay", code: "paystack-opay-duplicate" }],
      [{ name: "OPay", code: "flutterwave-opay" }],
    );
    expect(result).toHaveLength(1);
    expect(result[0].paystackBankCode).toBe("paystack-opay");
    expect(result[0].flutterwaveBankCode).toBe("flutterwave-opay");
    expect(result[0].supportedBy).toEqual(["PAYSTACK", "FLUTTERWAVE"]);
  });
});
