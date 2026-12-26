import { describe, expect, it } from "vitest";

import { isTemporaryMonnifyTransportFailure } from "../../src/modules/payments/monnify/monnify.client.js";

describe("Monnify authentication retry policy", () => {
  it.each([502, 503, 504])("retries temporary upstream HTTP %s responses", (status) => {
    expect(isTemporaryMonnifyTransportFailure({ response: { status } })).toBe(true);
  });
  it.each([400, 401, 403, 404])("does not retry permanent HTTP %s responses", (status) => {
    expect(isTemporaryMonnifyTransportFailure({ response: { status } })).toBe(false);
  });
  it.each(["ECONNRESET", "ETIMEDOUT", "ECONNABORTED", "EAI_AGAIN", "ENETUNREACH"])("retries temporary network error %s", (code) => {
    expect(isTemporaryMonnifyTransportFailure({ code })).toBe(true);
  });
  it("does not retry unknown network errors", () => {
    expect(isTemporaryMonnifyTransportFailure({ code: "ERR_INVALID_URL" })).toBe(false);
  });
});
