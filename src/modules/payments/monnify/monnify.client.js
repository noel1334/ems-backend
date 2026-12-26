import axios from "axios";
import { createHash } from "node:crypto";
import { createMonnifyTokenCache } from "./monnify.token-cache.js";
import AppError from "../../../common/errors/AppError.js";
import logger from "../../../config/logger.js";
import { decryptMonnifySecret } from "./monnify.crypto.js";
import { monnifyFailureMessage } from "./monnify.utils.js";
import { unwrapMonnifyTransactionRows } from "./monnify.reconciliation.utils.js";

const baseUrl = (environment) => {
  const normalized = String(environment || "sandbox").trim().toLowerCase();
  if (normalized === "live" || normalized === "production") return "https://api.monnify.com";
  if (normalized === "sandbox" || normalized === "test") return "https://sandbox.monnify.com";
  throw new AppError("The saved Monnify environment is invalid. Select Sandbox or Live and save the connection again.", 503, { code: "MONNIFY_ENVIRONMENT_INVALID" });
};

export const isTemporaryMonnifyTransportFailure = (error) => {
  const status = Number(error?.response?.status || 0);
  const code = String(error?.code || "").toUpperCase();
  return [502, 503, 504].includes(status)
    || (!error?.response && ["ECONNRESET", "ETIMEDOUT", "ECONNABORTED", "EAI_AGAIN", "ENETUNREACH"].includes(code));
};

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function monnifyLogin(root, auth) {
  const maxAttempts = 3;
  let lastError;
  let attempts = 0;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    attempts = attempt;
    try {
      const response = await axios.post(`${root}/api/v1/auth/login`, {}, {
        headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json" },
        timeout: 20000,
      });
      return response;
    } catch (error) {
      lastError = error;
      // Authentication only creates a short-lived access token. Retrying this
      // request is safe; transfer, payroll, payment and OTP POST requests are
      // deliberately never retried by this helper.
      if (!isTemporaryMonnifyTransportFailure(error) || attempt === maxAttempts) break;
      const retryAfter = Number(error?.response?.headers?.["retry-after"]);
      const delay = Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(5000, Math.max(500, retryAfter * 1000))
        : 500 * (2 ** (attempt - 1));
      await wait(delay);
    }
  }
  if (lastError) lastError.monnifyAuthAttempts = attempts;
  throw lastError;
}
async function fetchMonnifyAccessToken({ root, auth }) {
  const authResponse = await monnifyLogin(root, auth);
  const body = authResponse?.data;
  if (!body?.requestSuccessful || !body?.responseBody?.accessToken) {
    const providerCode = String(body?.responseCode || "MONNIFY_AUTHENTICATION_FAILED");
    throw new AppError(
      body?.responseMessage || "Monnify authentication failed or did not return an access token.",
      providerCode === "99" ? 502 : 422,
      {
        code: providerCode,
        details: {
          provider: "MONNIFY",
          providerCode,
          providerMessage: body?.responseMessage || null,
          providerResponse: {
            requestSuccessful: body?.requestSuccessful ?? false,
            responseCode: body?.responseCode || null,
            responseMessage: body?.responseMessage || null,
          },
        },
      },
    );
  }
  return {
    accessToken: body.responseBody.accessToken,
    expiresIn: body.responseBody.expiresIn ?? body.expiresIn ?? 3600,
  };
}

const monnifyTokenCache = createMonnifyTokenCache({ login: fetchMonnifyAccessToken });
const monnifyTokenCacheKey = (root, auth) => createHash("sha256").update(`${root}\0${auth}`).digest("hex");

const safeMonnifyUpstreamDiagnostics = (error) => {
  const headers = error?.response?.headers || {};
  const safeHeaders = {};
  for (const key of ["x-request-id", "x-correlation-id", "cf-ray", "retry-after", "server", "via", "date"]) {
    const value = headers[key] ?? headers[key.toLowerCase()];
    if (value != null) safeHeaders[key] = String(value).slice(0, 160);
  }
  const body = error?.response?.data;
  let safeBody = null;
  if (typeof body === "string") {
    safeBody = body.replace(/[\r\n\t]+/g, " ").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 300) || null;
  } else if (body && typeof body === "object") {
    const allowed = ["status", "error", "message", "responseCode", "responseMessage", "timestamp", "path", "requestId", "traceId"];
    safeBody = Object.fromEntries(allowed.filter((key) => body[key] != null).map((key) => [key, String(body[key]).slice(0, 200)]));
    if (!Object.keys(safeBody).length) safeBody = null;
  }
  return { safeHeaders, safeBody };
};

const shouldTryLegacyDisbursementPath = (error) => {
  const status = Number(error?.statusCode || 0);
  const providerCode = String(error?.details?.providerCode || error?.code || "").toUpperCase();
  return status === 404 || status === 405 || providerCode === "D02";
};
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
export async function monnifyRequest(connection, method, path, { data, params } = {}) {
  const apiKey = decryptMonnifySecret(connection.apiKeyCiphertext);
  const apiSecret = decryptMonnifySecret(connection.apiSecretCiphertext);
  const auth = Buffer.from(`${apiKey}:${apiSecret}`).toString("base64");
  const root = baseUrl(connection.environment);
  const safeParams = params ? Object.fromEntries(Object.entries(params).map(([key, value]) => [key, key.toLowerCase().includes("account") ? `••••${String(value || "").slice(-4)}` : value])) : undefined;
  let requestDiagnostic = { method: "POST", path: "/api/v1/auth/login", query: null, phase: "AUTHENTICATION", environment: String(connection.environment || "sandbox").trim().toLowerCase(), apiHost: new URL(root).host };
  try {
    const cacheKey = monnifyTokenCacheKey(root, auth);
    const accessToken = await monnifyTokenCache.get(cacheKey, { root, auth });
    requestDiagnostic = { method: String(method).toUpperCase(), path, query: safeParams || null, phase: "PROVIDER_API", environment: String(connection.environment || "sandbox").trim().toLowerCase(), apiHost: new URL(root).host };
    const requestConfig = { method, url: `${root}${path}`, data, params, timeout: 30000, headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" } };
    const normalizedMethod = String(method).toUpperCase();
    // Only retry idempotent reads. Never automatically retry transfers, OTP,
    // payment initialization, or any other POST request.
    const maxAttempts = normalizedMethod === "GET" ? 3 : 1;
    let response;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        response = await axios(requestConfig);
        break;
      } catch (requestError) {
        const status = Number(requestError?.response?.status || 0);
        const networkCode = String(requestError?.code || "").toUpperCase();
        const retryable = normalizedMethod === "GET" && (
          [502, 503, 504].includes(status)
          || (!requestError?.response && ["ECONNRESET", "ETIMEDOUT", "ECONNABORTED", "EAI_AGAIN"].includes(networkCode))
        );
        if (!retryable || attempt === maxAttempts) throw requestError;
        const retryAfter = Number(requestError?.response?.headers?.["retry-after"]);
        const delayMs = Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(5000, Math.max(500, retryAfter * 1000))
          : 500 * (2 ** (attempt - 1));
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    return unwrap(response);
  } catch (error) {
    if (error instanceof AppError) {
      error.details = { ...(error.details || {}), provider: "MONNIFY", request: error.details?.request || requestDiagnostic };
      logger.warn({ companyId: connection.companyId || null, error: error.message, httpStatus: error.statusCode || null, providerCode: error.details?.providerCode || error.code || null, authAttempts: error.monnifyAuthAttempts || null, request: error.details?.request || requestDiagnostic }, "Monnify request failed");
      throw error;
    }
    const status = error?.response?.status || 502;
    const body = error?.response?.data;
    const upstreamDiagnostics = safeMonnifyUpstreamDiagnostics(error);
    logger.warn({ companyId: connection.companyId || null, error: error?.message, upstreamHttpStatus: error?.response?.status || null, upstreamErrorCode: error?.code || null, authAttempts: error?.monnifyAuthAttempts || 1, request: requestDiagnostic, upstreamHeaders: upstreamDiagnostics.safeHeaders, upstreamBody: upstreamDiagnostics.safeBody }, "Monnify upstream request failed");
    const providerCode = String(body?.responseCode || "MONNIFY_UPSTREAM_ERROR");
    throw new AppError(
      body?.responseCode ? monnifyFailureMessage(providerCode, body?.responseMessage) : (error.message || "Unable to reach Monnify."),
      providerCode === "99" ? 502 : (status >= 400 && status < 500 ? status : 502),
      {
        code: providerCode,
        details: {
          provider: "MONNIFY",
          providerCode,
          providerMessage: body?.responseMessage || null,
          upstreamHttpStatus: error?.response?.status || null,
          upstreamErrorCode: error?.code || null,
          upstreamHeaders: upstreamDiagnostics.safeHeaders,
          upstreamBody: upstreamDiagnostics.safeBody,
          authAttempts: error?.monnifyAuthAttempts || 1,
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
