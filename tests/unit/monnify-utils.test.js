import { describe, expect, it } from "vitest";
import {
  canonicalMonnifyBankName,
  monnifyFailureMessage,
  normalizeMonnifyBanks,
  findMonnifyBanksByName,
  findMonnifyBulkBanksByName,
} from "../../src/modules/payments/monnify/monnify.utils.js";

describe("Monnify beneficiary safeguards", () => {
  it("normalizes bank-name variants without treating different banks as equal", () => {
    expect(canonicalMonnifyBankName("Access Bank Plc")).toBe(canonicalMonnifyBankName("Access bank"));
    expect(canonicalMonnifyBankName("Zenith Bank")).not.toBe(canonicalMonnifyBankName("Unity Bank"));
    expect(canonicalMonnifyBankName("Moniepoint MFB")).toBe(canonicalMonnifyBankName("Moniepoint MFB"));
    expect(canonicalMonnifyBankName("Loma MFB")).toBe(canonicalMonnifyBankName("Loma Microfinance Bank"));
    expect(canonicalMonnifyBankName("OPay Digital Services Limited")).toBe(canonicalMonnifyBankName("OPay"));
  });

  it("matches both Monnify OPay directory labels to the OPay institution without merging their codes", () => {
    const banks = normalizeMonnifyBanks([
      { name: "OPAY 3", code: "999992" },
      { name: "PAYCOM (OPAY)", code: "305" },
    ]);

    expect(canonicalMonnifyBankName("OPay Digital Services Limited")).toBe("opay");
    expect(canonicalMonnifyBankName("OPAY 3")).toBe("opay");
    expect(canonicalMonnifyBankName("PAYCOM (OPAY)")).toBe("opay");
    expect(findMonnifyBanksByName(banks, "OPay")).toEqual(banks);
    expect(findMonnifyBulkBanksByName(banks, "OPay")).toEqual([{ name: "PAYCOM (OPAY)", code: "305" }]);
    expect(banks.map((bank) => bank.code)).toEqual(["999992", "305"]);
  });

  it("supports existing institution aliases when comparing a saved bank name to Monnify's directory", () => {
    const banks = normalizeMonnifyBanks([{ name: "Guaranty Trust Bank Plc", code: "058" }]);
    const aliases = new Map([["gtbank", "guarantytrust"], ["guarantytrust", "guarantytrust"]]);
    const normalizeWithAliases = (value) => {
      const key = canonicalMonnifyBankName(value);
      return aliases.get(key) || key;
    };

    expect(findMonnifyBanksByName(banks, "GTBank", normalizeWithAliases)).toEqual(banks);
  });

  it("prefers OPay’s 3-digit bulk alias while preserving longer codes for single and other-bank transfers", () => {
    const banks = normalizeMonnifyBanks([
      { name: "OPAY 3", code: "999992" },
      { name: "PAYCOM (OPAY)", code: "305" },
      { name: "Moniepoint MFB", code: "50515" },
    ]);

    expect(findMonnifyBanksByName(banks, "OPay").map((bank) => bank.code)).toEqual(["999992", "305"]);
    expect(findMonnifyBulkBanksByName(banks, "OPay").map((bank) => bank.code)).toEqual(["305"]);
    expect(findMonnifyBulkBanksByName(banks, "Moniepoint MFB")).toEqual([{ name: "Moniepoint MFB", code: "50515" }]);
  });

  it("does not match an OPay code to an unrelated institution", () => {
    const banks = normalizeMonnifyBanks([
      { name: "OPAY 3", code: "999992" },
      { name: "Access Bank", code: "044" },
    ]);

    expect(findMonnifyBanksByName(banks, "Access Bank")).toEqual([{ name: "Access Bank", code: "044" }]);
    expect(findMonnifyBanksByName(banks, "OPay")).toEqual([{ name: "OPAY 3", code: "999992" }]);
  });

  it("normalizes the current Monnify bank-directory response and preserves directory codes", () => {
    expect(normalizeMonnifyBanks([
      { name: "Access bank", code: "044" },
      { bankName: "Zenith Bank Plc", bankCode: "057" },
      { name: "Invalid code", code: "ABC" },
      { name: "Duplicate access label", code: "044" },
    ])).toEqual([
      { name: "Access bank", code: "044" },
      { name: "Zenith Bank Plc", code: "057" },
    ]);
  });

  it("preserves Moniepoint's Monnify directory code instead of substituting its NIP code", () => {
    const banks = normalizeMonnifyBanks([{ name: "Moniepoint Microfinance Bank", code: "50515" }]);
    expect(banks).toEqual([{ name: "Moniepoint Microfinance Bank", code: "50515" }]);
    expect(banks[0].code).not.toBe("090405");
  });

  it("does not describe Monnify code 99 as a confirmed invalid beneficiary", () => {
    const message = monnifyFailureMessage("99", "Invalid account details supplied");
    expect(message).toMatch(/unexpected processing error/i);
    expect(message).toMatch(/does not confirm.*account.*invalid/i);
    expect(message).toContain("Invalid account details supplied");
  });

  it("gives D03 the definitive invalid-account explanation", () => {
    expect(monnifyFailureMessage("D03", "Invalid account details supplied")).toMatch(/D03.*invalid account details/i);
  });
});
