import axios from "axios";
import { createHash } from "node:crypto";
import AppError from "../../../common/errors/AppError.js";
import { decryptMonnifySecret } from "./monnify.crypto.js";
import { monnifyFailureMessage } from "./monnify.utils.js";
import { unwrapMonnifyTransactionRows } from "./monnify.reconciliation.utils.js";
import { createMonnifyTokenCache } from "./monnify.token-cache.js";

const baseUrl = (environment) => {
  const normalized = String(environment || "sandbox").trim().toLowerCase();
  if (["live", "production"].includes(normalized)) return "https://api.monnify.com";
  if (["sandbox", "test"].includes(normalized)) return "https://sandbox.monnify.com";
  throw new AppError("The saved Monnify environment is invalid. Select Sandbox or Live and save the connection again.", 503, { code: "MONNIFY_ENVIRONMENT_INVALID" });
};

export const isTemporaryMonnifyTransportFailure = (error) => {
  const status = Number(error?.response?.status || 0);
  const code = String(error?.code || "").toUpperCase();
  return [429, 502, 503, 504].includes(status)
    || (!error?.response && ["ECONNRESET", "ETIMEDOUT", "ECONNABORTED", "EAI_AGAIN", "ENETUNREACH"].includes(code));
};

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function monnifyLogin(root, auth) {
  let lastError;
  let attempts = 0;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    attempts = attempt;
    try {
      const response = await axios.post(`${root}/api/v1/auth/login`, {}, {
        headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json" },
        timeout: 20000,
      });
      const body = response?.data;
      if (!body?.requestSuccessful || !body?.responseBody?.accessToken) {
        const providerCode = String(body?.responseCode || "MONNIFY_AUTHENTICATION_FAILED");
        throw new AppError(body?.responseMessage || "Monnify authentication failed or did not return an access token.", providerCode === "99" ? 502 : 422, {
          code: providerCode,
          details: { provider: "MONNIFY", providerCode, providerMessage: body?.responseMessage || null, request: { method: "POST", path: "/api/v1/auth/login", phase: "AUTHENTICATION" } },
        });
      }
      return { accessToken: body.responseBody.accessToken, expiresIn: body.responseBody.expiresIn ?? body.expiresIn ?? 3600 };
    } catch (error) {
      lastError = error;
      if (error instanceof AppError || !isTemporaryMonnifyTransportFailure(error) || attempt === 3) break;
      const retryAfterHeader = error?.response?.headers?.["retry-after"];
      const retryAfterSeconds = Number(retryAfterHeader);
      const delay = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
        ? Math.min(5000, Math.max(500, retryAfterSeconds * 1000))
        : 500 * (2 ** (attempt - 1));
      await wait(delay);
    }
  }
  if (lastError) lastError.monnifyAuthAttempts = attempts;
  throw lastError || new Error("Monnify authentication failed.");
}

const tokenCache = createMonnifyTokenCache({ login: ({ root, auth }) => monnifyLogin(root, auth) });
const tokenCacheKey = (root, auth) => createHash("sha256").update(`${root}\0${auth}`).digest("hex");

const unwrap = (response) => {
  const body = response?.data;
  if (!body?.requestSuccessful) {
    const providerCode = String(body?.responseCode || "MONNIFY_REQUEST_FAILED");
    throw new AppError(
      monnifyFailureMessage(providerCode, body?.responseMessage),
      providerCode === "99" ? 502 : 422,
      {
        code: providerCode,
        details: {
          provider: "MONNIFY",
          providerCode,
          providerMessage: body?.responseMessage || null,
          providerResponse: {
            requestSuccessful: false,
            responseCode: providerCode,
            responseMessage: body?.responseMessage || null,
          },
        },
      },
    );
  }
  return body.responseBody ?? body;
};

const safeRequestParams = (params) => params
  ? Object.fromEntries(Object.entries(params).map(([key, value]) => [key, key.toLowerCase().includes("account") ? `••••${String(value || "").slice(-4)}` : value]))
  : null;

const shouldTryLegacyDisbursementPath = (error) => {
  const status = Number(error?.statusCode || 0);
  const providerCode = String(error?.details?.providerCode || error?.code || "").toUpperCase();
  return status === 404 || status === 405 || providerCode === "D02";
};
export async function monnifyRequest(connection, method, path, { data, params } = {}) {
  const apiKey = decryptMonnifySecret(connection.apiKeyCiphertext);
  const apiSecret = decryptMonnifySecret(connection.apiSecretCiphertext);
  const auth = Buffer.from(`${apiKey}:${apiSecret}`).toString("base64");
  const root = baseUrl(connection.environment);
  const normalizedMethod = String(method || "GET").toUpperCase();
  const requestDiagnostic = {
    method: normalizedMethod,
    path,
    query: safeRequestParams(params),
    phase: "PROVIDER_API",
    environment: String(connection.environment || "sandbox").trim().toLowerCase(),
    apiHost: new URL(root).host,
  };
  const key = tokenCacheKey(root, auth);

  try {
    let accessToken = await tokenCache.get(key, { root, auth });
    let response;
    try {
      response = await axios({
        method: normalizedMethod,
        url: `${root}${path}`,
        data,
        params,
        timeout: 30000,
        headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      });
    } catch (error) {
      // A stale/revoked token can produce 401. Retry only idempotent GET calls;
      // never automatically replay transfer, payroll, payment or OTP POSTs.
      if (normalizedMethod !== "GET" || Number(error?.response?.status) !== 401) throw error;
      tokenCache.invalidate(key);
      accessToken = await tokenCache.get(key, { root, auth });
      response = await axios({
        method: normalizedMethod,
        url: `${root}${path}`,
        data,
        params,
        timeout: 30000,
        headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      });
    }
    return unwrap(response);
  } catch (error) {
    if (error instanceof AppError) {
      error.details = { ...(error.details || {}), provider: "MONNIFY", request: error.details?.request || requestDiagnostic };
      throw error;
    }
    const status = error?.response?.status || 502;
    const body = error?.response?.data;
    const providerCode = String(body?.responseCode || (status === 503 ? "MONNIFY_UPSTREAM_UNAVAILABLE" : "MONNIFY_UPSTREAM_ERROR"));
    const upstreamMessage = typeof body?.responseMessage === "string" ? body.responseMessage : null;
    throw new AppError(
      upstreamMessage || (status === 503
        ? "Monnify's authentication or API service is temporarily unavailable (HTTP 503). Please wait and refresh again; no wallet or payroll funds were changed."
        : (error?.message || "Unable to reach Monnify.")),
      status >= 400 && status < 500 ? status : 502,
      {
        code: providerCode,
        details: {
          provider: "MONNIFY",
          providerCode,
          providerMessage: upstreamMessage,
          upstreamHttpStatus: error?.response?.status || null,
          upstreamErrorCode: error?.code || null,
          authAttempts: error?.monnifyAuthAttempts || null,
          environment: String(connection.environment || "sandbox").trim().toLowerCase(),
          apiHost: new URL(root).host,
          request: requestDiagnostic,
          providerResponse: body && typeof body === "object" ? {
            requestSuccessful: body.requestSuccessful ?? null,
            responseCode: body.responseCode ?? null,
            responseMessage: body.responseMessage ?? null,
          } : null,
        },
      },
    );
  }
}
export const monnifyEndpoints = {
  initializeTransaction: (connection, payload) => monnifyRequest(connection, "POST", "/api/v1/merchant/transactions/init-transaction", { data: payload }),
  verifyTransaction: (connection, paymentReference) => monnifyRequest(connection, "GET", "/api/v2/merchant/transactions/query", { params: { paymentReference } }),
  // Monnify's authenticated Get Banks endpoint is exactly GET /api/v1/banks.
  // Do not append a provider-specific query parameter; consume its responseBody codes.
  banks: (connection) => monnifyRequest(connection, "GET", "/api/v1/banks"),
  validateAccount: async (connection, accountNumber, bankCode) => {
    try {
      return await monnifyRequest(connection, "GET", "/api/v2/disbursements/account/validate", { params: { accountNumber, bankCode } });
    } catch (error) {
      // Monnify code 99 is an unexpected provider error, not proof of an invalid
      // beneficiary. Retry this read-only Name Enquiry once before surfacing it.
      if (String(error?.code || error?.details?.providerCode || "").toUpperCase() !== "99") throw error;
      return monnifyRequest(connection, "GET", "/api/v2/disbursements/account/validate", { params: { accountNumber, bankCode } });
    }
  },
  balance: (connection, accountNumber) => monnifyRequest(connection, "GET", "/api/v2/disbursements/wallet-balance", { params: { accountNumber } }),
  settlementDetail: (connection, reference) => monnifyRequest(connection, "GET", "/api/v1/settlement-detail", { params: { reference } }),
  transactionsBySettlement: (connection, reference, page = 0, size = 50) => monnifyRequest(connection, "GET", "/api/v1/transactions/find-by-settlement-reference", { params: { reference, page, size } }),
  submitBatch: (connection, payload) => monnifyRequest(connection, "POST", "/api/v2/disbursements/batch", { data: payload }),
  submitSingle: (connection, payload) => monnifyRequest(connection, "POST", "/api/v2/disbursements/single", { data: payload }),
  authorizeSingle: (connection, reference, authorizationCode) => monnifyRequest(connection, "POST", "/api/v2/disbursements/single/validate-otp", { data: { reference, authorizationCode } }),
  singleStatus: (connection, reference) => monnifyRequest(connection, "GET", "/api/v2/disbursements/single/summary", { params: { reference } }),
  authorizeBatch: (connection, reference, authorizationCode) => monnifyRequest(connection, "POST", "/api/v2/disbursements/batch/validate-otp", { data: { reference, authorizationCode } }),
  // Bulk payroll authorization has its own resend endpoint and payload. Do not use the single-transfer resend route here.
  resendBatchOtp: (connection, batchReference) => monnifyRequest(connection, "POST", "/api/v2/disbursements/batch/resend-otp", { data: { batchReference } }),
  batchStatus: async (connection, reference) => {
    try {
      // Current Monnify documentation: GET /disbursements/bulk/summary?batchReference=...
      return await monnifyRequest(connection, "GET", "/api/v2/disbursements/bulk/summary", { params: { batchReference: reference } });
    } catch (error) {
      if (!shouldTryLegacyDisbursementPath(error)) throw error;
      // Compatibility with Monnify's older documented batch-summary route.
      return monnifyRequest(connection, "GET", "/api/v2/disbursements/batch/summary", { params: { reference } });
    }
  },
  batchTransactions: async (connection, reference, pageNo = 0, pageSize = 100) => {
    const all = [];
    let page = pageNo;
    let totalPages = null;
    // Monnify documents Get Bulk Transfer Transactions at the collection URL
    // /api/v2/disbursements/bulk/ (not /bulk/{batchReference}/transactions).
    // Restrict the collection query to this batch and fetch every page.
    do {
      let payload;
      try {
        // Current Monnify documentation uses the bulk collection endpoint.
        payload = await monnifyRequest(connection, "GET", "/api/v2/disbursements/bulk/", {
          params: { batchReference: reference, pageNo: page, pageSize },
        });
      } catch (error) {
        if (!shouldTryLegacyDisbursementPath(error)) throw error;
        // Older Monnify API reference specifies this per-batch route. It is a
        // read-only compatibility fallback for accounts still on that route.
        payload = await monnifyRequest(connection, "GET", `/api/v2/disbursements/bulk/${encodeURIComponent(reference)}/transactions`, {
          params: { pageNo: page, pageSize },
        });
      }
      const rows = unwrapMonnifyTransactionRows(payload);
      if (Array.isArray(rows)) all.push(...rows);
      const pages = Number(payload?.totalPages ?? payload?.data?.totalPages ?? payload?.page?.totalPages ?? payload?.pagination?.totalPages ?? payload?.data?.page?.totalPages);
      if (Number.isFinite(pages) && pages > 0) totalPages = pages;
      if (totalPages !== null) {
        page += 1;
      } else {
        if (!Array.isArray(rows) || rows.length < pageSize) break;
        page += 1;
      }
      if (page - pageNo >= 50) break;
    } while (totalPages === null || page < totalPages);
    // Defensively retain only rows belonging to the requested batch if the
    // provider returns a wider transaction collection despite the filter.
    const matchingRows = all.filter((row) => {
      const rowBatchReference = String(row?.batchReference ?? row?.batch?.batchReference ?? row?.batch?.reference ?? "").trim();
      return !rowBatchReference || rowBatchReference === String(reference).trim();
    });
    return { content: matchingRows, totalElements: matchingRows.length, totalPages: totalPages ?? (matchingRows.length ? Math.ceil(matchingRows.length / pageSize) : 0) };
  },
};
