/**
 * In-process cache for short-lived Monnify access tokens.
 * Keys are SHA-256 fingerprints; credentials and tokens are never logged.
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
    for (const [key, entry] of entries) if (entry.expiresAt <= current) entries.delete(key);
    while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
  };
  return {
    async get(key, context) {
      const cacheKey = String(key || "");
      if (!cacheKey) throw new TypeError("A Monnify token cache key is required.");
      const cached = entries.get(cacheKey);
      if (cached && cached.expiresAt > now() + safetyWindowMs) return cached.accessToken;
      if (cached) entries.delete(cacheKey);
      if (pending.has(cacheKey)) return pending.get(cacheKey);
      const request = Promise.resolve().then(() => login(context)).then((result) => {
        const accessToken = String(result?.accessToken || "").trim();
        if (!accessToken) throw new Error("Monnify login did not return an access token.");
        const seconds = Number(result?.expiresIn);
        const advertisedTtl = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : fallbackTtlMs;
        const ttl = Math.min(fallbackTtlMs, advertisedTtl) - safetyWindowMs;
        if (ttl > 0) {
          entries.delete(cacheKey);
          entries.set(cacheKey, { accessToken, expiresAt: now() + ttl });
          trim();
        }
        return accessToken;
      }).finally(() => {
        if (pending.get(cacheKey) === request) pending.delete(cacheKey);
      });
      pending.set(cacheKey, request);
      return request;
    },
    invalidate(key) { entries.delete(String(key || "")); },
    clear() { entries.clear(); pending.clear(); },
    get size() { trim(); return entries.size; },
  };
}
