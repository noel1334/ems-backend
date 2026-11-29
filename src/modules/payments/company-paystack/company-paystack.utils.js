const TRUE_VALUES = new Set(["true", "1", "yes", "on"]);

const ACCOUNT_VALIDATION_ERROR = /cannot resolve account|invalid account(?: number)?|account number.{0,50}(?:invalid|does not match|mismatch|not found)|(?:bank|recipient|beneficiar).{0,50}(?:invalid|unsupported|does not match|mismatch|not found)|(?:invalid|unsupported).{0,50}(?:bank code|recipient|beneficiar)|fraud watchlist/i;

/** Only account/beneficiary-specific 4xx responses are safe to skip per employee.
 * Authentication, throttling, network and provider failures must abort the whole
 * preparation phase before any transfer is initiated.
 */
export function isSkippablePaystackAccountError(error) {
  const status = Number(error?.statusCode || error?.response?.status || 0);
  const message = String(error?.message || error?.details?.providerMessage || error?.details?.message || "");
  return (status === 400 || status === 422) && ACCOUNT_VALIDATION_ERROR.test(message);
}

export function isSkippablePaystackRecipientError(error) {
  return isSkippablePaystackAccountError(error);
}

/**
 * Live payroll must always resolve beneficiaries before submission. Paystack's
 * TEST environment has a small daily allowance for resolving real bank
 * accounts, so sandbox previews skip /bank/resolve by default and rely on
 * recipient creation as the provider-side preflight before any test transfer.
 * Operators may opt in to consume a sandbox lookup with the env flag.
 */
export function shouldResolvePaystackAccounts(environment, env = process.env) {
  if (String(environment).toLowerCase() === "live") return true;
  const configured = String(env.PAYSTACK_COMPANY_VALIDATE_BANK_ACCOUNTS_IN_SANDBOX ?? "false").trim().toLowerCase();
  return TRUE_VALUES.has(configured);
}

/** Detect Paystack's observed TEST-mode daily cap for real bank lookups. */
export function isPaystackSandboxResolveLimitError(message) {
  const raw = String(message || "");
  return /test\s+mode.*daily\s+limit.*(?:\d+|three).*live\s+bank\s+resolves?\s+exceeded/i.test(raw)
    || /daily\s+limit.*live\s+bank\s+resolves?\s+exceeded/i.test(raw);
}

/** Partition only rows that passed the preview's actual checks. In TEST mode this is
 * intentionally a local/simulation eligibility check, not a claim of live bank verification. */
export function partitionPaystackEmployees(employees = []) {
  const rows = Array.isArray(employees) ? employees : [];
  return {
    eligible: rows.filter((employee) => employee?.valid === true),
    skipped: rows.filter((employee) => employee?.valid !== true),
  };
}

/** A preview can proceed with partial eligibility, but never with zero eligible employees. */
export function canSubmitPaystackPreview({ environment, validCount, insufficientBalance, providerValidationComplete }) {
  if (Number(validCount || 0) < 1 || Boolean(insufficientBalance)) return false;
  if (String(environment).toLowerCase() === "test") return true;
  return Boolean(providerValidationComplete);
}


/**
 * A transfer initiation can be safely treated as rejected only when Paystack
 * returned a definitive client-side rejection. Timeouts, duplicate-reference
 * conflicts, throttling, and server/upstream errors remain uncertain because
 * the provider may already have accepted the transfer.
 */
export function isDefinitivePaystackTransferRejection(error) {
  const status = Number(error?.statusCode || error?.response?.status || 0);
  if (!Number.isInteger(status) || status < 400 || status >= 500) return false;
  const message = String(error?.details?.providerMessage || error?.message || "");
  // Some duplicate/already-processing errors can be returned with a 400 as
  // well as 409. Treat them as uncertain and require reference reconciliation.
  if (/duplicate|already exists|already used|already processed|already submitted|reference.{0,50}(?:exists|used|processed)|transfer.{0,50}(?:already|processing|queued)/i.test(message)) return false;
  // Paystack may describe processor/bank-side instability as a 4xx response.
  // Those errors must remain under review rather than releasing the payroll row.
  if (/system malfunction|temporarily unavailable|timed?\s*out|socket|gateway|internal server|upstream|processor.{0,30}(?:down|unavailable)/i.test(message)) return false;
  // These responses can occur after a request has been accepted or while the
  // provider is still processing it; never release the payroll row on them.
  if ([408, 409, 425, 429, 499].includes(status)) return false;
  return true;
}

/**
 * A still-pending employee can be sent as an individual Paystack transfer only
 * when no earlier company batch has an accepted or uncertain reference for the
 * employee. Paystack batch records are deliberately fail-closed when the
 * transaction map is missing. A batch explicitly marked as having initiated no
 * transfers is safe to bypass, provided its saved map does not contain the row.
 */
export function isPaystackSinglePaymentSafeForPendingDisbursement(disbursementId, batches = []) {
  const id = String(disbursementId || "").trim();
  if (!id || !Array.isArray(batches)) return false;

  const terminalBatchStatuses = new Set(["SUCCESS", "TEST_SUCCESS", "COMPLETED_WITH_ERRORS"]);
  for (const batch of batches) {
    const response = batch?.providerResponse && typeof batch.providerResponse === "object"
      ? batch.providerResponse
      : {};
    const status = String(batch?.providerStatus || "").trim().toUpperCase();
    const explicitlyNoTransfers = ["FAILED", "SUBMISSION_REJECTED"].includes(status)
      && response.transfersInitiated === false;
    if (explicitlyNoTransfers) continue;

    const map = response._emsTransactionMap;
    if (!Array.isArray(map)) return false;
    if (map.some((item) => String(item?.disbursementId || "").trim() === id)) return false;
    if (map.length === 0) return false;

    // An in-flight BULK batch is safe to bypass only after every intended row
    // has a persisted reference and every chunk has been accepted by Paystack.
    // A SINGLE OTP or any unknown submission must be reconciled first.
    const knownSubmittedBatchStatus = ["PROCESSING", "AWAITING_VERIFICATION"].includes(status);
    const completeBulkSubmission = knownSubmittedBatchStatus
      && batch?.transferMode === "BULK"
      && Number(batch?.totalTransactions) > 0
      && map.length === Number(batch.totalTransactions)
      && Array.isArray(response.chunks)
      && response.chunks.length > 0
      && response.chunks.every((chunk) => String(chunk?.status || "").toUpperCase() === "ACCEPTED");
    if (!terminalBatchStatuses.has(status) && !completeBulkSubmission) return false;
  }

  return true;
}


/** Prepare recipients independently so one bad beneficiary does not block valid colleagues. */
export async function preparePaystackRecipients(employees, createRecipient, summarizeFailure, concurrency = 4) {
  const rows = Array.isArray(employees) ? employees : [];
  const results = new Array(rows.length);
  let nextIndex = 0;
  let hasFatalFailure = false;
  const runnerCount = Math.min(Math.max(1, Number(concurrency) || 1), rows.length);
  await Promise.all(Array.from({ length: runnerCount }, async () => {
    while (true) {
      if (hasFatalFailure) return;
      const index = nextIndex;
      nextIndex += 1;
      if (index >= rows.length) return;
      const row = rows[index];
      try {
        results[index] = { ok: true, item: await createRecipient(row) };
      } catch (error) {
        const failure = summarizeFailure(row, error);
        const skippable = isSkippablePaystackRecipientError(error);
        if (!skippable) hasFatalFailure = true;
        results[index] = { ok: false, skippable, row, failure, error };
      }
    }
  }));
  return {
    prepared: results.filter((result) => result?.ok).map((result) => result.item),
    failed: results.filter((result) => result && !result.ok && result.skippable).map(({ row, failure }) => ({ row, failure })),
    fatal: results.filter((result) => result && !result.ok && !result.skippable).map(({ row, failure, error }) => ({ row, failure, error })),
  };
}

/** Translate Paystack's common account-resolution failure into a safe action. */
export function explainPaystackAccountError(message, bankCode) {
  const raw = String(message || "Paystack could not validate this bank account.").trim();
  if (/cannot resolve account|bank code.{0,40}account number.{0,40}match/i.test(raw)) {
    const code = String(bankCode || "").trim();
    return `Paystack could not match this account number to the selected Paystack bank${code ? ` (code ${code})` : ""}. Confirm the 10-digit account number and re-select the correct Paystack bank. This does not change the employee's Flutterwave or Monnify bank details.`;
  }
  if (/account number is invalid|invalid account number/i.test(raw)) {
    return `Paystack rejected this account number. Confirm the employee's 10-digit account number and selected Paystack bank. This does not change the employee's Flutterwave or Monnify bank details.`;
  }
  return raw.slice(0, 500);
}

/** Safe, employee-specific diagnostics. Never include the full account number. */
export function recipientFailureSummary(row, error) {
  const rawMessage = error?.message || "Paystack could not create this transfer recipient.";
  const message = explainPaystackAccountError(rawMessage, row?._bankCode);
  return {
    employee: String(row?.employee || "Employee").slice(0, 120),
    bankName: String(row?.bankName || "Unknown bank").slice(0, 120),
    bankCode: String(row?._bankCode || "").slice(0, 20),
    accountNumberLast4: String(row?.accountNumberLast4 || "").slice(-4),
    code: String(error?.code || error?.details?.code || "PAYSTACK_RECIPIENT_FAILED").slice(0, 80),
    message,
  };
}


/** Detect the explicit Paystack Starter Business transfer restriction.
 * A successful balance read is not evidence that transfers are enabled.
 */
export function classifyPaystackTransferCapability(error) {
  const message = String(error?.details?.providerMessage || error?.message || "").trim();
  const normalized = message.toLowerCase();
  if (/starter business/.test(normalized) && /(third.party payout|transfer|payout)/.test(normalized)) {
    return {
      status: "RESTRICTED",
      code: "PAYSTACK_STARTER_BUSINESS_TRANSFER_RESTRICTED",
      message: "Paystack has restricted transfers on this account because it is registered as a Starter Business. A successful balance check does not remove this restriction. The account holder must ask Paystack about Registered Business eligibility or connect an eligible company account.",
    };
  }
  return null;
}
