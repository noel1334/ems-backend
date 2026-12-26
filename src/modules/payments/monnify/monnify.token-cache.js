/**
 * Per-process Monnify access-token cache.
 *
 * Monnify access tokens are short lived. Cache them by a one-way credential
 * fingerprint, deduplicate concurrent logins, and expire them before the
 * provider's advertised expiry. Raw API keys, secrets and tokens are never
 * used as Map keys or logged.
 */
export function createMonnifyTokenCache({
  login,
  now = () => Date.now(),
  safetyWindowMs = 60_000,
  fallbackTtlMs = 55 * 60_000,
  maxEntries = 256,
} = {}) {
  if (typeof login !== "function") throw new TypeError("A Monnify login function is required.");

  const entries = new Map();
  const pending = new Map();

  const trim = () => {
    const current = now();
    for (const [key, value] of entries) {
      if (value.expiresAt <= current) entries.delete(key);
    }
    while (entries.size > maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      entries.delete(oldestKey);
    }
  };

  return {
    async get(key, context) {
      const cacheKey = String(key || "");
      if (!cacheKey) throw new TypeError("A Monnify token cache key is required.");

      const cached = entries.get(cacheKey);
      if (cached && cached.expiresAt > now() + safetyWindowMs) return cached.accessToken;
      if (cached) entries.delete(cacheKey);

      const existing = pending.get(cacheKey);
      if (existing) return existing;

      const request = Promise.resolve()
        .then(() => login(context))
        .then((result) => {
          const accessToken = String(result?.accessToken || "").trim();
          if (!accessToken) throw new Error("Monnify login did not return an access token.");

          const seconds = Number(result?.expiresIn);
          const advertisedTtlMs = Number.isFinite(seconds) && seconds > 0
            ? seconds * 1000
            : fallbackTtlMs;
          const ttlMs = Math.min(fallbackTtlMs, advertisedTtlMs) - safetyWindowMs;
          if (ttlMs > 0) {
            entries.delete(cacheKey);
            entries.set(cacheKey, { accessToken, expiresAt: now() + ttlMs });
            trim();
          }
          return accessToken;
        })
        .finally(() => {
          if (pending.get(cacheKey) === request) pending.delete(cacheKey);
        });

      pending.set(cacheKey, request);
      return request;
    },

    invalidate(key) {
      entries.delete(String(key || ""));
    },

    clear() {
      entries.clear();
      pending.clear();
    },

    get size() {
      trim();
      return entries.size;
    },
  };
}
