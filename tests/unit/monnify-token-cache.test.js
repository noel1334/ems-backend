import { describe, expect, it, vi } from "vitest";
import { createMonnifyTokenCache } from "../../src/modules/payments/monnify/monnify.token-cache.js";

describe("Monnify access-token cache", () => {
  it("reuses a token for the same credential fingerprint", async () => {
    const login = vi.fn().mockResolvedValue({ accessToken: "token-a", expiresIn: 3600 });
    const cache = createMonnifyTokenCache({ login });
    await expect(cache.get("fingerprint-a", {})).resolves.toBe("token-a");
    await expect(cache.get("fingerprint-a", {})).resolves.toBe("token-a");
    expect(login).toHaveBeenCalledTimes(1);
  });
  it("deduplicates simultaneous logins", async () => {
    let resolve;
    const login = vi.fn(() => new Promise((r) => { resolve = r; }));
    const cache = createMonnifyTokenCache({ login });
    const a = cache.get("same", {}); const b = cache.get("same", {});
    await Promise.resolve(); resolve({ accessToken: "shared", expiresIn: 3600 });
    await expect(Promise.all([a, b])).resolves.toEqual(["shared", "shared"]);
    expect(login).toHaveBeenCalledTimes(1);
  });
  it("does not share tokens between different credentials", async () => {
    const login = vi.fn(async ({ label }) => ({ accessToken: label, expiresIn: 3600 }));
    const cache = createMonnifyTokenCache({ login });
    await expect(cache.get("a", { label: "A" })).resolves.toBe("A");
    await expect(cache.get("b", { label: "B" })).resolves.toBe("B");
    expect(login).toHaveBeenCalledTimes(2);
  });
  it("expires a token before provider expiry", async () => {
    let time = 1000;
    const login = vi.fn().mockResolvedValue({ accessToken: "short", expiresIn: 2 });
    const cache = createMonnifyTokenCache({ login, now: () => time, safetyWindowMs: 500, fallbackTtlMs: 5000 });
    await cache.get("a", {});
    time += 1600;
    await cache.get("a", {});
    expect(login).toHaveBeenCalledTimes(2);
  });
  it("allows retry after a failed login", async () => {
    const login = vi.fn().mockRejectedValueOnce(new Error("temporary")).mockResolvedValue({ accessToken: "recovered", expiresIn: 3600 });
    const cache = createMonnifyTokenCache({ login });
    await expect(cache.get("a", {})).rejects.toThrow("temporary");
    await expect(cache.get("a", {})).resolves.toBe("recovered");
  });
  it("invalidates a token", async () => {
    const login = vi.fn().mockResolvedValue({ accessToken: "token", expiresIn: 3600 });
    const cache = createMonnifyTokenCache({ login });
    await cache.get("a", {}); cache.invalidate("a"); await cache.get("a", {});
    expect(login).toHaveBeenCalledTimes(2);
  });
});
