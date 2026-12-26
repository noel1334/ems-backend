import { describe, expect, it, vi } from "vitest";
import { createMonnifyTokenCache } from "../../src/modules/payments/monnify/monnify.token-cache.js";

describe("Monnify access-token cache", () => {
  it("reuses a token for the same credential fingerprint", async () => {
    const login = vi.fn().mockResolvedValue({ accessToken: "token-a", expiresIn: 3600 });
    const cache = createMonnifyTokenCache({ login });

    await expect(cache.get("fingerprint-a", { companyId: "one" })).resolves.toBe("token-a");
    await expect(cache.get("fingerprint-a", { companyId: "one" })).resolves.toBe("token-a");

    expect(login).toHaveBeenCalledTimes(1);
  });

  it("deduplicates simultaneous logins for the same credentials", async () => {
    let finishLogin;
    const login = vi.fn(() => new Promise((resolve) => { finishLogin = resolve; }));
    const cache = createMonnifyTokenCache({ login });

    const first = cache.get("fingerprint-a", {});
    const second = cache.get("fingerprint-a", {});
    await Promise.resolve();
    expect(login).toHaveBeenCalledTimes(1);

    finishLogin({ accessToken: "shared-token", expiresIn: 3600 });
    await expect(Promise.all([first, second])).resolves.toEqual(["shared-token", "shared-token"]);
  });

  it("does not share tokens across different credential fingerprints", async () => {
    const login = vi.fn()
      .mockResolvedValueOnce({ accessToken: "token-a", expiresIn: 3600 })
      .mockResolvedValueOnce({ accessToken: "token-b", expiresIn: 3600 });
    const cache = createMonnifyTokenCache({ login });

    await expect(cache.get("fingerprint-a", {})).resolves.toBe("token-a");
    await expect(cache.get("fingerprint-b", {})).resolves.toBe("token-b");
    expect(login).toHaveBeenCalledTimes(2);
  });

  it("refreshes tokens before their advertised expiry", async () => {
    let clock = 1_000;
    const login = vi.fn()
      .mockResolvedValueOnce({ accessToken: "first", expiresIn: 120 })
      .mockResolvedValueOnce({ accessToken: "second", expiresIn: 120 });
    const cache = createMonnifyTokenCache({ login, now: () => clock, safetyWindowMs: 10_000, fallbackTtlMs: 55 * 60_000 });

    await expect(cache.get("fingerprint-a", {})).resolves.toBe("first");
    clock += 111_000;
    await expect(cache.get("fingerprint-a", {})).resolves.toBe("second");
    expect(login).toHaveBeenCalledTimes(2);
  });

  it("allows a failed login to be attempted again", async () => {
    const login = vi.fn()
      .mockRejectedValueOnce(new Error("temporary provider failure"))
      .mockResolvedValueOnce({ accessToken: "recovered", expiresIn: 3600 });
    const cache = createMonnifyTokenCache({ login });

    await expect(cache.get("fingerprint-a", {})).rejects.toThrow("temporary provider failure");
    await expect(cache.get("fingerprint-a", {})).resolves.toBe("recovered");
    expect(login).toHaveBeenCalledTimes(2);
  });

  it("supports explicit token invalidation", async () => {
    const login = vi.fn()
      .mockResolvedValueOnce({ accessToken: "first", expiresIn: 3600 })
      .mockResolvedValueOnce({ accessToken: "second", expiresIn: 3600 });
    const cache = createMonnifyTokenCache({ login });

    await cache.get("fingerprint-a", {});
    cache.invalidate("fingerprint-a");
    await expect(cache.get("fingerprint-a", {})).resolves.toBe("second");
    expect(login).toHaveBeenCalledTimes(2);
  });
});
