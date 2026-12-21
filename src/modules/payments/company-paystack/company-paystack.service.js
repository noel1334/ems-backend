import crypto from "node:crypto";
import Decimal from "decimal.js";
import prisma from "../../../config/database.js";
import AppError from "../../../common/errors/AppError.js";
import { claimPayrollFundingRoute } from "../../payroll/payroll.funding-route.service.js";
import { encryptCompanyPaystackSecret, decryptCompanyPaystackSecret } from "./company-paystack.crypto.js";
import { companyPaystackEndpoints } from "./company-paystack.client.js";
import { canSubmitPaystackPreview, explainPaystackAccountError, isPaystackSandboxResolveLimitError, isPaystackSinglePaymentSafeForPendingDisbursement, isDefinitivePaystackTransferRejection, isSkippablePaystackAccountError, partitionPaystackEmployees, preparePaystackRecipients, recipientFailureSummary, shouldResolvePaystackAccounts, classifyPaystackTransferCapability } from "./company-paystack.utils.js";
import { estimatePaystackTransferFee } from "../../payroll/payroll.payout.config.js";

const asText = (value) => String(value ?? "").trim();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}
const toKobo = (amount) => {
  const value = new Decimal(amount);
  const kobo = value.mul(100);
  if (!value.isFinite() || !value.isPositive() || !kobo.isInteger() || !Number.isSafeInteger(kobo.toNumber())) throw new AppError("Salary amount must be positive and exactly representable in kobo.", 400, { code: "PAYSTACK_INVALID_AMOUNT" });
  return kobo.toNumber();
};
const toNaira = (kobo) => Number(kobo || 0) / 100;
const environmentOf = (key) => key.startsWith("sk_test_") ? "test" : key.startsWith("sk_live_") ? "live" : null;
const secretDigest = (key) => crypto.createHash("sha256").update(key).digest("hex").slice(0, 20);
const normalizeName = (value) => String(value || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((v) => v.length > 1);
function namesCompatible(savedName, providerName) {
  const saved = [...new Set(normalizeName(savedName))]; const resolved = [...new Set(normalizeName(providerName))];
  if (!saved.length || !resolved.length) return false;
  if (saved.join(" ") === resolved.join(" ")) return true;
  const shorter = saved.length <= resolved.length ? saved : resolved; const longer = saved.length <= resolved.length ? resolved : saved;
  return shorter.length >= 2 && shorter.every((token) => longer.includes(token));
}
const safeConnection = (row) => row ? ({ connected: true, environment: row.environment, isActive: row.isActive, lastTestedAt: row.lastTestedAt, lastKnownBalance: row.lastKnownBalance == null ? null : String(row.lastKnownBalance), maskedKey: `••••${row.keyLast4 || ""}`, transferEligibilityStatus: row.transferEligibilityStatus || "UNKNOWN", transferEligibilityMessage: row.transferEligibilityMessage || null, transferEligibilityCheckedAt: row.transferEligibilityCheckedAt || null, webhookPath: "/api/v1/payments/webhooks/paystack", updatedAt: row.updatedAt }) : ({ connected: false });

export async function getConnection(companyId) {
  return safeConnection(await prisma.companyPaystackConnection.findUnique({ where: { companyId } }));
}

async function assertNoUnresolvedPaystackOperations(companyId) {
  const [openBatches, singleCandidates, pendingWalletPayments] = await Promise.all([
    prisma.companyPaystackBatch.count({ where: { companyId, providerStatus: { in: ["SUBMITTING", "SUBMISSION_UNKNOWN", "PENDING_AUTHORIZATION", "AWAITING_VERIFICATION", "PROCESSING", "PENDING"] } } }),
    prisma.payrollDisbursement.findMany({
      where: { companyId, provider: "PAYSTACK_COMPANY", status: { in: ["PROCESSING", "REQUIRES_REVIEW"] } },
      select: { providerResponse: true },
    }),
    prisma.payment.findMany({
      where: { companyId, provider: "PAYSTACK", purpose: "WALLET_FUNDING", status: "PENDING" },
      select: { metadata: true },
    }),
  ]);
  const openSingleTransfers = singleCandidates.filter((row) => row.providerResponse?._emsSingleTransfer === true).length;
  const companyWalletCheckouts = pendingWalletPayments.filter((row) => row.metadata?.__gatewayOwner === "COMPANY_PAYSTACK").length;
  if (openBatches || openSingleTransfers || companyWalletCheckouts) {
    throw new AppError(
      "This company has unresolved Paystack activity. Verify or reconcile its payroll batches, individual transfers and pending wallet-funding checkout before replacing or removing the secret key.",
      409,
      { code: "PAYSTACK_OPEN_OPERATIONS", details: { openBatches, openSingleTransfers, companyWalletCheckouts } },
    );
  }
}

export async function saveConnection(companyId, rawKey) {
  const key = asText(rawKey);
  const environment = environmentOf(key);
  if (!environment || !/^sk_(test|live)_[A-Za-z0-9]+$/.test(key)) throw new AppError("Enter a valid Paystack secret key beginning with sk_test_ or sk_live_. Do not enter a public key.", 400, { code: "PAYSTACK_SECRET_KEY_INVALID" });
  await assertNoUnresolvedPaystackOperations(companyId);
  const data = { secretKeyCiphertext: encryptCompanyPaystackSecret(key), environment, keyLast4: key.slice(-4), isActive: true, transferEligibilityStatus: "UNKNOWN", transferEligibilityMessage: null, transferEligibilityCheckedAt: null };
  const row = await prisma.companyPaystackConnection.upsert({ where: { companyId }, create: { companyId, ...data }, update: data });
  return safeConnection(row);
}

export async function removeConnection(companyId) {
  await assertNoUnresolvedPaystackOperations(companyId);
  await prisma.companyPaystackConnection.deleteMany({ where: { companyId } });
  return { connected: false };
}

async function requiredConnection(companyId) {
  const row = await prisma.companyPaystackConnection.findUnique({ where: { companyId } });
  if (!row?.isActive) throw new AppError("Connect this company's Paystack secret key first.", 409, { code: "PAYSTACK_COMPANY_NOT_CONNECTED" });
  return row;
}

function balanceDetails(response) {
  const entries = Array.isArray(response?.data) ? response.data : [];
  const ngn = entries.find((entry) => String(entry.currency || "").toUpperCase() === "NGN");
  if (!ngn || !Number.isFinite(Number(ngn.balance))) throw new AppError("Paystack did not return an NGN balance for this company account.", 502, { code: "PAYSTACK_NGN_BALANCE_MISSING" });
  return { balanceKobo: Number(ngn.balance), balance: toNaira(ngn.balance), currency: "NGN" };
}

export async function testConnection(companyId) {
  const connection = await requiredConnection(companyId);
  const balance = balanceDetails(await companyPaystackEndpoints.balance(connection));
  await prisma.companyPaystackConnection.update({ where: { companyId }, data: { lastTestedAt: new Date(), lastKnownBalance: new Decimal(balance.balance).toDecimalPlaces(2) } });
  return { connected: true, environment: connection.environment, balance: balance.balance, currency: "NGN", balanceKobo: balance.balanceKobo, source: "COMPANY_PAYSTACK_BALANCE", transferEligibilityStatus: connection.transferEligibilityStatus || "UNKNOWN", transferEligibilityMessage: connection.transferEligibilityMessage || "Balance access is verified; transfer permission has not yet been confirmed by a transfer request." };
}

async function recordTransferCapabilityFailure(companyId, error) {
  const capability = classifyPaystackTransferCapability(error);
  if (!capability) return null;
  await prisma.companyPaystackConnection.updateMany({
    where: { companyId },
    data: { transferEligibilityStatus: capability.status, transferEligibilityMessage: capability.message, transferEligibilityCheckedAt: new Date() },
  });
  return capability;
}

async function recordTransferCapabilitySuccess(companyId, environment) {
  await prisma.companyPaystackConnection.updateMany({
    where: { companyId },
    data: { transferEligibilityStatus: environment === "live" ? "AVAILABLE" : "TEST_ACCEPTED", transferEligibilityMessage: environment === "live" ? "Paystack accepted a LIVE transfer request. Continue to reconcile its final status." : "Paystack accepted a TEST-mode transfer request. This does not establish LIVE transfer eligibility.", transferEligibilityCheckedAt: new Date() },
  });
}

export async function getSettlementStatus(companyId, options = {}) {
  const connection = await requiredConnection(companyId);
  const page = Math.max(1, Math.min(1000, Number.parseInt(options.page, 10) || 1));
  const from = options.from ? new Date(options.from) : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const to = options.to ? new Date(options.to) : new Date();
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to) {
    throw new AppError("Settlement date range is invalid.", 400, { code: "PAYSTACK_SETTLEMENT_DATE_RANGE_INVALID" });
  }

  const [balancePayload, settlementResult] = await Promise.all([
    companyPaystackEndpoints.balance(connection),
    companyPaystackEndpoints
      .settlements(connection, { page, perPage: 50, from: from.toISOString(), to: to.toISOString() })
      .then((payload) => ({ payload, error: null }))
      .catch((error) => ({ payload: null, error })),
  ]);

  const balance = balanceDetails(balancePayload);
  const checkedAt = new Date();
  const settlements = (Array.isArray(settlementResult.payload?.data) ? settlementResult.payload.data : []).map((item) => ({
    id: String(item.id),
    status: String(item.status || "unknown").toUpperCase(),
    currency: item.currency || "NGN",
    totalAmount: Number(item.total_amount || 0) / 100,
    effectiveAmount: Number(item.effective_amount || 0) / 100,
    totalFees: Number(item.total_fees || 0) / 100,
    totalProcessed: Number(item.total_processed || 0) / 100,
    settlementDate: item.settlement_date || null,
    createdAt: item.createdAt || null,
    updatedAt: item.updatedAt || null,
  }));

  await prisma.companyPaystackConnection.update({
    where: { companyId },
    data: {
      lastTestedAt: checkedAt,
      lastKnownBalance: new Decimal(balance.balance).toDecimalPlaces(2),
      lastFundingCheckAt: checkedAt,
      lastSettlementCheckAt: checkedAt,
      ...(settlementResult.error ? {} : { lastSettlementSnapshot: settlements }),
    },
  });

  return {
    provider: "PAYSTACK",
    connected: true,
    environment: connection.environment,
    currency: "NGN",
    disbursementBalance: balance.balance,
    availableDisbursementBalance: balance.balance,
    balanceSource: "LIVE_PROVIDER_BALANCE",
    balanceCheckedAt: checkedAt.toISOString(),
    settlementMonitoring: {
      supported: true,
      source: "PAYSTACK_SETTLEMENTS_API",
      settlements,
      pagination: settlementResult.payload?.meta || null,
      checkedAt: checkedAt.toISOString(),
      warning: settlementResult.error?.message || null,
      settlementWindow: { from: from.toISOString(), to: to.toISOString() },
    },
    manualTopUp: {
      required: balance.balance <= 0,
      method: "PAYSTACK_DASHBOARD_TOPUP_OR_PT_ACCOUNT",
      dashboardUrl: "https://dashboard.paystack.com/",
      requiresRegisteredBusiness: true,
      apiInitiatedByEms: false,
      instructions: "Paystack Transfer Balance top-ups are available to Registered Businesses. Open the Paystack Dashboard, use Home or Balance → Top-up and complete Paystack Checkout. If the business has an activated PT account, a bank transfer to that PT account automatically tops up the Paystack balance. A regular EMS/Paystack charge checkout must not be represented as a transfer-balance top-up. Refresh this live balance after Paystack confirms the top-up.",
    },
    note: "Paystack settlement history reports settlement activity. The live NGN /balance response is authoritative for transfer readiness; a settlement record does not itself prove funds are currently available for payroll.",
  };
}

// Shared method name for the automatic read-only funding monitor and API controller.
export async function getFundingStatus(companyId, options = {}) {
  return getSettlementStatus(companyId, options);
}

export async function listBanks(companyId) {
  const connection = await requiredConnection(companyId);
  const rows = [];
  let page = 1;
  let pageCount = 1;
  // Paystack is paginated (maximum 100 per page). Follow its metadata rather
  // than returning only the first 100 banks; retain a safety ceiling.
  while (page <= Math.min(pageCount, 100)) {
    const response = await companyPaystackEndpoints.banks(connection, { page, perPage: 100 });
    const pageRows = Array.isArray(response.data) ? response.data : [];
    rows.push(...pageRows);
    const reported = Number(response.meta?.pageCount ?? response.meta?.page_count ?? 0);
    pageCount = Number.isFinite(reported) && reported > 0 ? reported : (pageRows.length >= 100 ? page + 1 : page);
    if (!pageRows.length || page >= pageCount) break;
    page += 1;
  }
  const byInstitution = new Map();
  for (const bank of rows) {
    const name = String(bank?.name ?? "").trim();
    const code = String(bank?.code ?? "").trim();
    if (!name || !code || bank.active === false) continue;
    const key = name.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/\b(the|plc|limited|ltd|nigeria|microfinance|mfb|digital|services|service|bank)\b/g, " ").replace(/[^a-z0-9]/g, "");
    if (!byInstitution.has(key)) byInstitution.set(key, { name, code, slug: bank.slug, active: true });
  }
  return [...byInstitution.values()].sort((a, b) => a.name.localeCompare(b.name));
}

const bankForEmployee = (employee) => {
  const accounts = [...(employee?.bankAccounts || [])].filter((account) => account.isActive).sort((a,b) => Number(Boolean(b.isPrimary))-Number(Boolean(a.isPrimary)) || new Date(b.updatedAt || 0)-new Date(a.updatedAt || 0));
  const account = accounts.find((item) => /^\d{10}$/.test(String(item.accountNumber || "")) && /^[A-Za-z0-9_-]{1,32}$/.test(String(item.paystackBankCode || "")) && asText(item.accountName).length >= 2);
  if (!account) return { error: "No active employee bank account has a valid 10-digit account number, account name and Paystack bank code." };
  return { account, bankCode: String(account.paystackBankCode) };
};
const employeeName = (employee) => [employee?.firstName, employee?.middleName, employee?.lastName].filter(Boolean).join(" ") || employee?.employeeNumber || "Employee";

async function preparePreview(companyId, periodId) {
  const connection = await requiredConnection(companyId);
  const period = await prisma.payrollPeriod.findFirst({ where: { id: periodId, companyId, deletedAt: null } });
  if (!period) throw new AppError("Payroll period not found.", 404);
  if (!["FINALIZED", "PARTIALLY_PAID"].includes(period.status)) throw new AppError("Only finalized payroll periods with outstanding employees can be sent through the company Paystack account.", 409, { code: "PAYSTACK_PERIOD_NOT_FINALIZED" });
  const rows = await prisma.payrollDisbursement.findMany({
    where: { companyId, periodId, status: "PENDING" },
    include: { employee: { include: { bankAccounts: { where: { isActive: true }, orderBy: [{ isPrimary: "desc" }, { updatedAt: "desc" }] } } }, payrollItem: { select: { id: true, netSalary: true, status: true } } },
    orderBy: { createdAt: "asc" },
  });
  const shouldResolve = shouldResolvePaystackAccounts(connection.environment);
  const employees = await mapWithConcurrency(rows, 4, async (row) => {
    const selected = bankForEmployee(row.employee);
    const errors = [];
    if (selected.error) errors.push(selected.error);
    if (!row.payrollItem || new Decimal(row.amount).minus(row.payrollItem.netSalary).abs().greaterThan("0.001")) errors.push("The disbursement amount does not match the finalized payroll net salary.");
    try { toKobo(row.amount); } catch (error) { errors.push(error.message); }
    // A manually entered code may be absent from the current directory. The
    // Paystack account-resolution/recipient endpoint is the final authority.
    // Keep the directory for discovery only; never substitute another code.
    let resolved = null;
    let sandboxResolutionDeferred = false;
    if (selected.account && !errors.length && shouldResolve) {
      try {
        const result = await companyPaystackEndpoints.resolveAccount(connection, selected.account.accountNumber, selected.bankCode);
        resolved = result.data;
        if (resolved?.account_number && String(resolved.account_number) !== String(selected.account.accountNumber)) {
          errors.push("Paystack returned a different account number than the one saved for this employee. Re-check the employee's account details before continuing.");
        }
        if (!namesCompatible(selected.account.accountName, resolved?.account_name)) errors.push(`The bank account resolves to "${resolved?.account_name || "unknown name"}", which does not sufficiently match the employee's saved account name.`);
      } catch (error) {
        if (connection.environment === "test" && isPaystackSandboxResolveLimitError(error.message)) {
          // A TEST-mode lookup quota is not evidence that an employee's bank
          // details are wrong. Defer provider acceptance to recipient creation.
          // All recipients are prepared before the first test transfer request.
          sandboxResolutionDeferred = true;
        } else if (isSkippablePaystackAccountError(error)) {
          errors.push(explainPaystackAccountError(error.message, selected.bankCode));
        } else {
          // A 401/429/5xx/network failure is not proof that this employee's
          // account is invalid. Abort preview rather than silently skip a good employee.
          throw error;
        }
      }
    }
    let estimatedFee = 0;
    try { estimatedFee = estimatePaystackTransferFee(Number(row.amount)); }
    catch (error) { errors.push(error.message || "Paystack transfer fee could not be estimated."); }
    const sandboxPreflight = connection.environment === "test" && (!shouldResolve || sandboxResolutionDeferred);
    return { disbursementId: row.id, employee: employeeName(row.employee), employeeId: row.employeeId, bankName: selected.account?.bankName || null, accountName: selected.account?.accountName || null, resolvedAccountName: resolved?.account_name || null, accountNumberLast4: selected.account?.accountNumber ? String(selected.account.accountNumber).slice(-4) : null, amount: new Decimal(row.amount).toFixed(2), estimatedFee: new Decimal(estimatedFee).toFixed(2), valid: errors.length === 0, validationStatus: errors.length ? "BLOCKED" : sandboxPreflight ? "SANDBOX_RECIPIENT_PREFLIGHT" : shouldResolve ? "PROVIDER_VERIFIED" : "LOCAL_ONLY", warnings: sandboxResolutionDeferred ? ["Paystack's TEST-mode daily live bank-lookup limit was reached. This beneficiary passed local checks only and is not bank-account verified in TEST mode."] : [], errors, _bankAccountId: selected.account?.id || null, _bankCode: selected.bankCode || null, _accountNumber: selected.account?.accountNumber || null, _accountName: selected.account?.accountName || null, _email: row.employee?.email || null };
  });
  if (!rows.length) throw new AppError("There are no pending disbursements in this payroll register. Refresh existing Paystack batches instead of submitting again.", 409, { code: "PAYSTACK_NO_PENDING_DISBURSEMENTS" });
  const digest = secretDigest(decryptCompanyPaystackSecret(connection.secretKeyCiphertext));
  const fingerprintSource = { companyId, periodId, environment: connection.environment, digest, rows: employees.map(({ disbursementId, amount, _bankAccountId, _bankCode, _accountNumber, _accountName }) => ({ disbursementId, amount, _bankAccountId, _bankCode, _accountNumber, _accountName })) };
  const fingerprint = crypto.createHash("sha256").update(JSON.stringify(fingerprintSource)).digest("hex");
  const { eligible } = partitionPaystackEmployees(employees);
  const validCount = eligible.length;
  const invalidCount = employees.length - validCount;
  // Preview totals and required balance include only employees who can enter the batch.
  const totalAmount = eligible.reduce((sum, item) => sum.plus(item.amount), new Decimal(0));
  const estimatedFees = eligible.reduce((sum, item) => sum.plus(item.estimatedFee), new Decimal(0));
  const providerValidationComplete = validCount > 0 && eligible.every((item) => item.validationStatus === "PROVIDER_VERIFIED");
  const accountValidationMode = providerValidationComplete ? "PAYSTACK_RESOLVED" : connection.environment === "test" ? "SANDBOX_RECIPIENT_PREFLIGHT" : "LOCAL_FORMAT_ONLY";
  return { connection, period, employees, fingerprint, totalAmount: totalAmount.toFixed(2), estimatedFees: estimatedFees.toFixed(2), estimatedRequiredBalance: totalAmount.plus(estimatedFees).toFixed(2), validCount, invalidCount, accountValidationMode, providerValidationComplete, balance: null };
}

export async function previewPayroll(companyId, periodId) {
  const preview = await preparePreview(companyId, periodId);
  let balance = null; let balanceError = null;
  try { balance = balanceDetails(await companyPaystackEndpoints.balance(preview.connection)); }
  catch (error) { balanceError = error.message; }
  if (balanceError) throw new AppError(`Could not confirm the company's Paystack balance: ${balanceError}`, 502, { code: "PAYSTACK_BALANCE_CHECK_FAILED" });
  const insufficientBalance = preview.connection.environment === "live" && balance.balance < Number(preview.estimatedRequiredBalance);
  const canSubmit = canSubmitPaystackPreview({ environment: preview.connection.environment, validCount: preview.validCount, insufficientBalance, providerValidationComplete: preview.providerValidationComplete });
  const sandboxMode = preview.connection.environment === "test";
  const hasDeferredResolve = preview.employees.some((item) => item.validationStatus === "SANDBOX_RECIPIENT_PREFLIGHT" && item.warnings?.length);
  const sandboxNote = "TEST mode: EMS skips Paystack /bank/resolve lookups by default because the TEST account has a small daily allowance for real-bank lookups. The preview performs local format and bank-directory checks only. Creating a transfer recipient is not bank-account verification; Paystack's own recipient example can return account_name=null. Paystack TEST bulk transfers are simulated and return success without real bank processing, so TEST mode cannot prove that a real employee account number and bank code will receive a live salary. Do not mark a TEST recipient as verified.";
  const notes = [sandboxMode ? sandboxNote : "Live transfers use this company's Paystack NGN balance, not its ordinary bank account or the EMS internal wallet.", preview.providerValidationComplete ? "Every eligible employee bank account was resolved by this company's Paystack integration during this preview." : sandboxMode ? (hasDeferredResolve ? "The Paystack TEST lookup quota was reached for some employees. They have only passed local checks; recipient creation does not verify the underlying account name or prove live creditability." : "Paystack bank-name resolution was intentionally skipped in TEST mode. Employees pass local format and bank-directory checks only; live account verification is unavailable from this TEST preview.") : "WARNING: provider account resolution is incomplete; live submission is disabled.", preview.invalidCount ? `${preview.invalidCount} blocked employee(s) will be skipped. They will not be included in this Paystack batch and will remain pending for correction and later payment.` : "All listed employees passed the preview checks.", "Do not replace a real employee's saved Paystack bank code with a test-only lookup code. Keep each employee's actual Paystack bank selection unchanged.", "Paystack bulk transfers require Transfers OTP to be disabled in this company's Paystack Dashboard. OTP authorization is supported for a single transfer only; multiple transfers cannot be approved with one Paystack bulk OTP.", "Bulk payroll is split into groups of at most 100 and Paystack requests are spaced by at least five seconds.", "The fee total is an estimate using the published Nigerian transfer pricing and the backend fee settings. Paystack checks the actual transfer amount plus fee before accepting each request.", "If this company has configured a Paystack Transfer Approval URL, that separate approval callback is not implemented in this version; configure and test it before using that integration."];
  return { payrollPeriodId: periodId, environment: preview.connection.environment, balance: balance.balance, balanceKobo: balance.balanceKobo, totalAmount: preview.totalAmount, estimatedFees: preview.estimatedFees, estimatedRequiredBalance: preview.estimatedRequiredBalance, totalTransactions: preview.validCount, totalEmployees: preview.employees.length, validCount: preview.validCount, invalidCount: preview.invalidCount, skippedCount: preview.invalidCount, accountValidationMode: preview.accountValidationMode, providerValidationComplete: preview.providerValidationComplete, insufficientBalance, canSubmit, previewFingerprint: preview.fingerprint, employees: preview.employees.map(({ _bankAccountId, _bankCode, _accountNumber, _accountName, _email, ...publicItem }) => publicItem), notes };
}

async function getOrCreateRecipient(companyId, connection, row) {
  const key = decryptCompanyPaystackSecret(connection.secretKeyCiphertext);
  const bankAccount = await prisma.employeeBankAccount.findUnique({ where: { id: row._bankAccountId } });
  if (!bankAccount || !bankAccount.isActive || bankAccount.employeeId !== row.employeeId
    || String(bankAccount.accountNumber || "") !== String(row._accountNumber || "")
    || String(bankAccount.accountName || "") !== String(row._accountName || "")
    || String(bankAccount.paystackBankCode || "") !== String(row._bankCode || "")) {
    throw new AppError("Employee bank details changed after preview. Run payroll preview again before submitting.", 409, { code: "PAYSTACK_BANK_ACCOUNT_CHANGED" });
  }
  // Keep tenant-owned recipient records out of EmployeeBankAccount's legacy platform
  // recipient cache. This prevents either payout route from overwriting the other's code.
  const fingerprint = crypto.createHmac("sha256", key).update([companyId, connection.environment, bankAccount.id, bankAccount.accountNumber, bankAccount.accountName, bankAccount.paystackBankCode].join("|" )).digest("hex");
  const cached = await prisma.companyPaystackRecipient.findUnique({
    where: { companyId_employeeBankAccountId_environment: { companyId, employeeBankAccountId: bankAccount.id, environment: connection.environment } },
  });
  if (cached && cached.fingerprint === fingerprint) return cached.recipientCode;
  const result = await companyPaystackEndpoints.createRecipient(connection, { type: "nuban", name: row._accountName, account_number: row._accountNumber, bank_code: row._bankCode, currency: "NGN", ...(row._email ? { email: row._email } : {}) });
  const recipientCode = result?.data?.recipient_code;
  if (!recipientCode) throw new AppError("Paystack did not return a transfer recipient code.", 502, { code: "PAYSTACK_RECIPIENT_CODE_MISSING" });
  await prisma.companyPaystackRecipient.upsert({
    where: { companyId_employeeBankAccountId_environment: { companyId, employeeBankAccountId: bankAccount.id, environment: connection.environment } },
    create: { companyId, employeeBankAccountId: bankAccount.id, environment: connection.environment, recipientCode, fingerprint },
    update: { recipientCode, fingerprint },
  });
  return recipientCode;
}

function newReference() { return `ems_${crypto.randomUUID().replace(/-/g, "")}`; }
function paystackStatus(data) { return String(data?.status || "pending").toLowerCase(); }

async function updateDisbursement(row, result, reference, environment = "live", isVerified = false) {
  const status = paystackStatus(result);
  const isSuccess = status === "success";
  const isFailure = ["failed", "reversed", "blocked", "rejected", "abandoned"].includes(status);
  const confirmedPaid = isVerified && isSuccess && environment === "live";
  const confirmedFailed = isVerified && isFailure;
  const sandboxSuccess = isSuccess && environment !== "live";
  const providerStatus = confirmedPaid ? "SUCCESS" : confirmedFailed ? status.toUpperCase() : sandboxSuccess ? "TEST_SUCCESS" : (isSuccess ? "SUCCESS_UNVERIFIED" : status.toUpperCase());
  const data = {
    provider: "PAYSTACK_COMPANY", method: "PAYSTACK_COMPANY_DIRECT", externalReference: reference,
    providerTransferId: result?.transfer_code ? String(result.transfer_code) : (result?.id ? String(result.id) : undefined),
    providerStatus, status: confirmedPaid ? "PAID" : confirmedFailed ? "FAILED" : "PROCESSING",
    providerResponse: row?.providerResponse?._emsSingleTransfer ? { ...(result && typeof result === "object" ? result : {}), _emsSingleTransfer: true, attempts: row.providerResponse.attempts || [], attemptNumber: row.providerResponse.attemptNumber } : result, failureReason: confirmedFailed ? (result?.reason || result?.message || `Paystack transfer status: ${status}`) : null,
    paidAt: confirmedPaid ? new Date() : null, verifiedAt: isVerified && (isSuccess || isFailure) ? new Date() : null,
  };
  if (isVerified) return prisma.payrollDisbursement.update({ where: { id: row.id }, data });
  // Do not let a delayed API response overwrite a concurrently verified webhook result.
  await prisma.payrollDisbursement.updateMany({ where: { id: row.id, verifiedAt: null }, data });
  return prisma.payrollDisbursement.findUnique({ where: { id: row.id } });
}

async function markPayrollPaidIfComplete(companyId, periodId) {
  await prisma.$transaction(async (tx) => {
    const rows = await tx.payrollDisbursement.findMany({
      where: { companyId, periodId },
      select: { id: true, status: true, payrollItemId: true },
    });
    if (!rows.length) return;

    if (rows.every((row) => row.status === "PAID")) {
      await tx.payrollItem.updateMany({ where: { id: { in: rows.map((row) => row.payrollItemId) }, companyId }, data: { status: "PAID" } });
      await tx.payrollPeriod.updateMany({ where: { id: periodId, companyId }, data: { status: "PAID" } });
      return;
    }

    const period = await tx.payrollPeriod.findFirst({ where: { id: periodId, companyId }, select: { status: true } });
    if (period?.status === "PAID") {
      await tx.payrollPeriod.updateMany({ where: { id: periodId, companyId, status: "PAID" }, data: { status: "FINALIZED" } });
      await tx.payrollItem.updateMany({ where: { companyId, periodId, status: "PAID" }, data: { status: "FINALIZED" } });
    }
  }, { isolationLevel: "Serializable" });
}

export async function submitPayroll(companyId, periodId, userId, previewFingerprint) {
  const connection = await requiredConnection(companyId);
  const otherProviderBatch = await prisma.companyMonnifyBatch.findFirst({
    where: { companyId, payrollPeriodId: periodId },
    select: { batchReference: true, providerStatus: true },
  });
  if (otherProviderBatch) throw new AppError(`This payroll period already has a Monnify batch (${otherProviderBatch.batchReference}, ${otherProviderBatch.providerStatus}). Reconcile that batch before switching providers. Only one provider route may pay a payroll period.`, 409, { code: "PAYROLL_PROVIDER_ROUTE_CONFLICT", details: { provider: "MONNIFY", batchReference: otherProviderBatch.batchReference, status: otherProviderBatch.providerStatus } });
  const preview = await preparePreview(companyId, periodId);
  if (!previewFingerprint || previewFingerprint !== preview.fingerprint) throw new AppError("Payroll or bank details changed after preview. Generate a new preview before submitting.", 409, { code: "PAYSTACK_PREVIEW_STALE" });

  const { eligible, skipped: previewSkipped } = partitionPaystackEmployees(preview.employees);
  if (!eligible.length) {
    throw new AppError("No employee passed Paystack's preview checks. No transfer batch was created. Correct the blocked bank or payroll records and preview again.", 422, {
      code: "PAYSTACK_NO_VALID_BENEFICIARIES",
      details: { skippedCount: previewSkipped.length, skippedEmployees: previewSkipped.map((row) => ({ employee: row.employee, bankName: row.bankName, accountNumberLast4: row.accountNumberLast4, code: "PAYSTACK_PREVIEW_BLOCKED", message: (row.errors || []).join(" ") || "Failed local/provider validation." })), transfersInitiated: false },
    });
  }

  const activeBatch = await prisma.companyPaystackBatch.findFirst({ where: { companyId, payrollPeriodId: periodId, providerStatus: { in: ["SUBMITTING", "SUBMISSION_UNKNOWN", "PENDING_AUTHORIZATION", "AWAITING_VERIFICATION", "PROCESSING", "PENDING"] } } });
  if (activeBatch) throw new AppError("A Paystack batch already exists for this payroll period. Refresh or reconcile it before another submission.", 409, { code: "PAYSTACK_BATCH_ALREADY_EXISTS", batchReference: activeBatch.batchReference });

  // Prepare each eligible recipient independently. A rejected bank/account is skipped,
  // while the remaining valid beneficiaries continue. No transfer endpoint is called
  // until every recipient-preparation attempt has completed.
  const recipientResult = await preparePaystackRecipients(
    eligible,
    async (row) => ({
      ...row,
      recipientCode: await getOrCreateRecipient(companyId, connection, row),
      reference: newReference(),
      amountKobo: toKobo(row.amount),
    }),
    (row, error) => ({
      ...recipientFailureSummary(row, error),
      code: error?.code || error?.details?.code || "PAYSTACK_RECIPIENT_FAILED",
      phase: "RECIPIENT_PREPARATION",
    }),
    4,
  );
  const recipientFailures = recipientResult.failed.map((result) => result.failure);
  const fatalRecipientFailures = recipientResult.fatal.map((result) => result.failure);
  const skippedEmployees = [
    ...previewSkipped.map((row) => ({
      employee: row.employee,
      bankName: row.bankName || "Unknown bank",
      accountNumberLast4: row.accountNumberLast4 || "",
      code: "PAYSTACK_PREVIEW_BLOCKED",
      phase: "PREVIEW_VALIDATION",
      message: (row.errors || []).join(" ") || "This employee did not pass Paystack preview validation.",
    })),
    ...recipientFailures,
  ];

  // Keep skipped disbursements pending and unattached to a Paystack batch so they
  // can be corrected and submitted later without affecting successful colleagues.
  for (const result of recipientResult.failed) {
    await prisma.payrollDisbursement.updateMany({
      where: { id: result.row.disbursementId, companyId, periodId, status: "PENDING", provider: null },
      data: { failureReason: `${result.failure.code}: ${result.failure.message}`.slice(0, 500) },
    });
  }

  // Do not convert operational failures (auth, rate limiting, timeout, provider
  // outage) into employee skips. No transfer batch exists yet, so safely abort.
  if (fatalRecipientFailures.length) {
    throw new AppError("Paystack recipient preparation encountered an operational error. No salary transfers were initiated. Retry after resolving the Paystack connection or provider issue.", 502, {
      code: "PAYSTACK_RECIPIENT_PREPARATION_INCOMPLETE",
      details: { transfersInitiated: false, preparedCount: recipientResult.prepared.length, skippedCount: skippedEmployees.length, skippedEmployees, operationalFailures: fatalRecipientFailures },
    });
  }

  const prepared = recipientResult.prepared;
  if (!prepared.length) {
    throw new AppError("Every otherwise eligible employee failed Paystack recipient preparation. No salary transfers were initiated; all affected employees remain pending.", 422, {
      code: "PAYSTACK_NO_PREPARED_RECIPIENTS",
      details: { skippedCount: skippedEmployees.length, skippedEmployees, transfersInitiated: false },
    });
  }

  const submittedTotal = prepared.reduce((sum, item) => sum.plus(item.amount), new Decimal(0));
  const submittedFees = prepared.reduce((sum, item) => sum.plus(item.estimatedFee || 0), new Decimal(0));
  const submittedRequired = submittedTotal.plus(submittedFees);
  if (connection.environment === "live") {
    const currentBalance = balanceDetails(await companyPaystackEndpoints.balance(connection));
    if (currentBalance.balance < Number(submittedRequired.toFixed(2))) {
      throw new AppError("The company's Paystack balance is lower than the eligible salary total plus estimated fees. Fund the Paystack balance and preview again. No salary transfers were initiated.", 409, {
        code: "PAYSTACK_INSUFFICIENT_BALANCE",
        balance: currentBalance.balance,
        required: submittedRequired.toFixed(2),
        totalAmount: submittedTotal.toFixed(2),
        estimatedFees: submittedFees.toFixed(2),
      });
    }
  }

  const batchReference = newReference();
  const mode = prepared.length === 1 ? "SINGLE" : "BULK";
  const skippedMetadata = { skippedEmployees, skippedCount: skippedEmployees.length, recipientFailures, transfersInitiated: false };
  // Re-check under a serializable transaction after recipient preparation so concurrent
  // admins cannot create two payroll batches for the same period.
  const batch = await prisma.$transaction(async (tx) => {
    await claimPayrollFundingRoute(tx, { companyId, periodId, fundingRoute: "DIRECT_PROVIDER", provider: "PAYSTACK" });
    const monnifyBatch = await tx.companyMonnifyBatch.findFirst({ where: { companyId, payrollPeriodId: periodId }, select: { batchReference: true, providerStatus: true } });
    if (monnifyBatch) throw new AppError(`This payroll period already has a Monnify batch (${monnifyBatch.batchReference}, ${monnifyBatch.providerStatus}). Reconcile it before switching providers.`, 409, { code: "PAYROLL_PROVIDER_ROUTE_CONFLICT" });
    const openBatch = await tx.companyPaystackBatch.findFirst({
      where: { companyId, payrollPeriodId: periodId, providerStatus: { in: ["SUBMITTING", "SUBMISSION_UNKNOWN", "PENDING_AUTHORIZATION", "AWAITING_VERIFICATION", "PROCESSING", "PENDING"] } },
      select: { batchReference: true, providerStatus: true },
    });
    if (openBatch) throw new AppError(`A Paystack batch already exists for this payroll period (${openBatch.batchReference}, ${openBatch.providerStatus}). Reconcile it before submitting another batch.`, 409, { code: "PAYSTACK_BATCH_ALREADY_EXISTS", batchReference: openBatch.batchReference });
    return tx.companyPaystackBatch.create({
      data: {
        companyId,
        payrollPeriodId: periodId,
        batchReference,
        providerStatus: "SUBMITTING",
        environment: connection.environment,
        transferMode: mode,
        totalAmount: submittedTotal,
        totalTransactions: prepared.length,
        submittedBy: userId,
        providerResponse: { phase: "RECIPIENTS_PREPARED", ...skippedMetadata },
      },
    });
  }, { isolationLevel: "Serializable" });

  try {
    if (mode === "SINGLE") {
      const item = prepared[0];
      const referenceMap = [{ reference: item.reference, disbursementId: item.disbursementId }];
      await prisma.$transaction(async (tx) => {
        const claimed = await tx.payrollDisbursement.updateMany({
          where: { id: item.disbursementId, companyId, periodId, status: "PENDING", provider: null, externalReference: null },
          data: { fundingRoute: "DIRECT_PROVIDER", provider: "PAYSTACK_COMPANY", method: "PAYSTACK_COMPANY_DIRECT", externalReference: item.reference, status: "PROCESSING", providerStatus: "SUBMITTING", providerResponse: { phase: "SUBMITTING" }, failureReason: null },
        });
        if (claimed.count !== 1) throw new AppError("A payroll row changed after preview and could not be reserved for the Paystack batch. No transfer was sent for this row; refresh and preview again.", 409, { code: "PAYSTACK_BATCH_ROW_ALREADY_CLAIMED" });
        await tx.companyPaystackBatch.update({ where: { id: batch.id }, data: { providerResponse: { ...skippedMetadata, transfersInitiated: false, _emsTransactionMap: referenceMap, reference: item.reference } } });
      }, { isolationLevel: "Serializable" });
      await prisma.companyPaystackBatch.update({ where: { id: batch.id }, data: { providerResponse: { ...skippedMetadata, transfersInitiated: true, _emsTransactionMap: referenceMap, reference: item.reference } } });
      let result;
      try { result = await companyPaystackEndpoints.initiateSingle(connection, { source: "balance", amount: item.amountKobo, recipient: item.recipientCode, reference: item.reference, reason: `EMS salary ${periodId}`.slice(0, 100), currency: "NGN" }); }
      catch (error) { await recordTransferCapabilityFailure(companyId, error); throw error; }
      await recordTransferCapabilitySuccess(companyId, connection.environment);
      const data = result.data || {};
      await updateDisbursement({ id: item.disbursementId }, data, item.reference, connection.environment, false);
      const status = paystackStatus(data);
      const providerStatus = status === "otp" ? "PENDING_AUTHORIZATION" : (connection.environment !== "live" && status === "success" ? "TEST_SUCCESS" : status === "success" ? "AWAITING_VERIFICATION" : "PROCESSING");
      await prisma.companyPaystackBatch.update({ where: { id: batch.id }, data: { providerStatus, providerResponse: { ...skippedMetadata, data, reference: item.reference, transferCode: data.transfer_code || null, _emsTransactionMap: referenceMap }, ...(status === "otp" ? {} : { authorizedAt: new Date() }) } });
      return {
        id: batch.id,
        batchReference,
        transferMode: mode,
        status: providerStatus,
        requiresOtp: status === "otp",
        totalAmount: Number(submittedTotal.toFixed(2)),
        totalTransactions: 1,
        skippedCount: skippedEmployees.length,
        skippedEmployees,
      };
    }

    const chunks = [];
    for (let i = 0; i < prepared.length; i += 100) chunks.push(prepared.slice(i, i + 100));
    const transactionMap = [];
    const chunkResults = [];
    for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
      const chunk = chunks[chunkIndex];
      const chunkReferences = chunk.map((item) => ({ reference: item.reference, disbursementId: item.disbursementId }));
      const chunkMeta = { index: chunkIndex + 1, status: "SUBMITTING", count: chunk.length, references: chunkReferences.map((item) => item.reference) };
      const nextTransactionMap = [...transactionMap, ...chunkReferences];
      const nextChunkResults = [...chunkResults, chunkMeta];
      await prisma.$transaction(async (tx) => {
        // Reserve every row in this chunk atomically. An individual transfer may
        // have claimed one since preview; never send a batch containing that row.
        for (const item of chunk) {
          const claimed = await tx.payrollDisbursement.updateMany({
            where: { id: item.disbursementId, companyId, periodId, status: "PENDING", provider: null, externalReference: null },
            data: { fundingRoute: "DIRECT_PROVIDER", provider: "PAYSTACK_COMPANY", method: "PAYSTACK_COMPANY_DIRECT", externalReference: item.reference, status: "PROCESSING", providerStatus: "SUBMITTING", failureReason: null },
          });
          if (claimed.count !== 1) throw new AppError("A payroll row changed after preview and could not be reserved for the Paystack batch. No transfer was sent for this chunk; refresh and preview again.", 409, { code: "PAYSTACK_BATCH_ROW_ALREADY_CLAIMED", details: { disbursementId: item.disbursementId } });
        }
        await tx.companyPaystackBatch.update({
          where: { id: batch.id },
          data: {
            providerStatus: chunkIndex === 0 ? "SUBMITTING" : "PROCESSING",
            providerResponse: { ...skippedMetadata, transfersInitiated: false, _emsTransactionMap: nextTransactionMap, chunks: nextChunkResults },
          },
        });
      }, { isolationLevel: "Serializable" });
      transactionMap.push(...chunkReferences);
      chunkResults.push(chunkMeta);
      try {
        // Persist intent immediately before the provider call. If the network drops,
        // the batch is treated as uncertain and reconciled rather than resubmitted.
        await prisma.companyPaystackBatch.update({ where: { id: batch.id }, data: { providerResponse: { ...skippedMetadata, transfersInitiated: true, _emsTransactionMap: transactionMap, chunks: chunkResults } } });
        const transfers = chunk.map((item) => ({ amount: item.amountKobo, recipient: item.recipientCode, reference: item.reference, reason: `EMS salary ${periodId}`.slice(0, 100) }));
        let result;
        try { result = await companyPaystackEndpoints.initiateBulk(connection, { source: "balance", currency: "NGN", transfers }); }
        catch (error) { await recordTransferCapabilityFailure(companyId, error); throw error; }
        await recordTransferCapabilitySuccess(companyId, connection.environment);
        const returned = Array.isArray(result.data) ? result.data : Array.isArray(result.data?.transfers) ? result.data.transfers : [];
        if (returned.length !== chunk.length) throw new AppError("Paystack accepted a response that could not be matched to every employee in this batch. The batch is locked for reconciliation; do not submit it again.", 502, { code: "PAYSTACK_RESPONSE_MAPPING_INCOMPLETE" });
        for (const item of chunk) {
          const providerItem = returned.find((candidate) => candidate.reference === item.reference);
          if (!providerItem) throw new AppError("A transfer reference was missing from Paystack's bulk response. The batch is locked for reconciliation; do not submit it again.", 502, { code: "PAYSTACK_RESPONSE_REFERENCE_MISSING" });
          await updateDisbursement({ id: item.disbursementId }, providerItem, item.reference, connection.environment, false);
        }
        chunkMeta.status = "ACCEPTED";
        chunkMeta.response = returned;
        await prisma.companyPaystackBatch.update({ where: { id: batch.id }, data: { providerStatus: "PROCESSING", providerResponse: { ...skippedMetadata, _emsTransactionMap: transactionMap, chunks: chunkResults } } });
      } catch (error) {
        const chunkProviderMessage = String(error?.details?.providerMessage || error?.message || "");
        const definitiveOtpRejection = /otp|one.?time password|transfer approval|two.?factor/i.test(chunkProviderMessage);
        const definitive = definitiveOtpRejection || isDefinitivePaystackTransferRejection(error);
        if (definitive) {
          await prisma.payrollDisbursement.updateMany({ where: { id: { in: chunk.map((item) => item.disbursementId) }, companyId, provider: "PAYSTACK_COMPANY", providerStatus: "SUBMITTING", verifiedAt: null }, data: { provider: null, method: "MANUAL_BANK_TRANSFER", externalReference: null, providerTransferId: null, providerStatus: null, providerResponse: null, status: "PENDING", failureReason: null, paidAt: null, verifiedAt: null } });
          transactionMap.splice(transactionMap.length - chunkReferences.length, chunkReferences.length);
          chunkMeta.status = "REJECTED";
          chunkMeta.error = error.message;
          await prisma.companyPaystackBatch.update({ where: { id: batch.id }, data: { providerStatus: transactionMap.length ? "PROCESSING" : "FAILED", providerResponse: { ...skippedMetadata, transfersInitiated: transactionMap.length > 0, _emsTransactionMap: transactionMap, chunks: chunkResults, error: error.message } } });
        } else {
          chunkMeta.status = "SUBMISSION_UNKNOWN";
          chunkMeta.error = error.message;
          await prisma.companyPaystackBatch.update({ where: { id: batch.id }, data: { providerStatus: "SUBMISSION_UNKNOWN", providerResponse: { ...skippedMetadata, _emsTransactionMap: transactionMap, chunks: chunkResults, error: error.message } } });
        }
        const providerMessage = String(error?.message || "");
        if (/otp|one.?time password|transfer approval|two.?factor/i.test(providerMessage)) {
          throw new AppError("Paystack rejected the bulk request because Transfers OTP/approval is enabled. Paystack's bulk endpoint cannot use OTP; disable Transfers OTP in this company's Paystack Dashboard for multi-employee payroll. A single eligible employee can use the single-transfer OTP flow.", 409, { code: "PAYSTACK_BULK_OTP_ENABLED" });
        }
        throw error;
      }
      if (chunkIndex < chunks.length - 1) await sleep(5000);
    }
    const acceptedStatuses = chunkResults.flatMap((chunk) => chunk.response || []).map((item) => paystackStatus(item));
    const allSuccess = acceptedStatuses.length === prepared.length && acceptedStatuses.every((status) => status === "success");
    const finalStatus = allSuccess ? (connection.environment === "live" ? "AWAITING_VERIFICATION" : "TEST_SUCCESS") : "PROCESSING";
    await prisma.companyPaystackBatch.update({ where: { id: batch.id }, data: { providerStatus: finalStatus, providerResponse: { ...skippedMetadata, _emsTransactionMap: transactionMap, chunks: chunkResults } } });
    return {
      id: batch.id,
      batchReference,
      transferMode: mode,
      status: finalStatus,
      requiresOtp: false,
      totalAmount: Number(submittedTotal.toFixed(2)),
      totalTransactions: prepared.length,
      chunks: chunks.length,
      skippedCount: skippedEmployees.length,
      skippedEmployees,
    };
  } catch (error) {
    const providerMessage = String(error?.details?.providerMessage || error?.message || "");
    const current = await prisma.companyPaystackBatch.findUnique({ where: { id: batch.id } });
    if (current?.providerStatus === "SUBMITTING") {
      const savedReferences = current.providerResponse?._emsTransactionMap || [];
      const definitiveBulkOtpRejection = mode === "BULK" && /otp|one.?time password|transfer approval|two.?factor/i.test(providerMessage);
      const definitive = savedReferences.length === 0 || definitiveBulkOtpRejection || isDefinitivePaystackTransferRejection(error);
      if (definitive && savedReferences.length) {
        await prisma.payrollDisbursement.updateMany({
          where: { companyId, id: { in: savedReferences.map((item) => item.disbursementId) }, provider: "PAYSTACK_COMPANY", providerStatus: "SUBMITTING", verifiedAt: null },
          data: { provider: null, method: "MANUAL_BANK_TRANSFER", externalReference: null, providerTransferId: null, providerStatus: null, providerResponse: null, status: "PENDING", failureReason: null, paidAt: null, verifiedAt: null },
        });
      }
      await prisma.companyPaystackBatch.update({ where: { id: batch.id }, data: { providerStatus: definitive ? "FAILED" : "SUBMISSION_UNKNOWN", providerResponse: { ...((current.providerResponse && typeof current.providerResponse === "object") ? current.providerResponse : {}), ...(definitive && savedReferences.length ? { transfersInitiated: false } : {}), error: { message: error.message, code: error?.code || "UPSTREAM_ERROR" } } } });
    }
    if (mode === "BULK" && /otp|one.?time password|transfer approval|two.?factor/i.test(providerMessage)) {
      throw new AppError("Paystack rejected the bulk request because Transfers OTP/approval is enabled. Paystack's bulk endpoint cannot use OTP; disable Transfers OTP in this company's Paystack Dashboard for multi-employee payroll. A single eligible employee can use the single-transfer OTP flow.", 409, { code: "PAYSTACK_BULK_OTP_ENABLED" });
    }
    throw error;
  }
}

export async function authorizeSingleTransfer(companyId, batchId, otp) {
  const batch = await prisma.companyPaystackBatch.findFirst({ where: { id: batchId, companyId } });
  if (!batch) throw new AppError("Paystack payroll batch not found.", 404);
  if (batch.transferMode !== "SINGLE" || batch.providerStatus !== "PENDING_AUTHORIZATION") throw new AppError("This Paystack batch is not awaiting single-transfer OTP authorization.", 409);
  if (!/^\d{4,10}$/.test(String(otp || ""))) throw new AppError("Enter the OTP sent by Paystack.", 400);
  const transferCode = batch.providerResponse?.transferCode;
  if (!transferCode) throw new AppError("Paystack transfer code is missing. Reconcile the batch before continuing.", 409);
  const connection = await requiredConnection(companyId);
  const result = await companyPaystackEndpoints.finalizeTransfer(connection, transferCode, otp);
  const data = result.data || {};
  const reference = batch.providerResponse?.reference;
  const disbursement = await prisma.payrollDisbursement.findFirst({ where: { companyId, externalReference: reference, provider: "PAYSTACK_COMPANY" } });
  if (disbursement) await updateDisbursement(disbursement, data, reference, connection.environment, false);
  const transferStatus = paystackStatus(data);
  await prisma.companyPaystackBatch.update({ where: { id: batch.id }, data: { providerStatus: connection.environment !== "live" && transferStatus === "success" ? "TEST_SUCCESS" : transferStatus === "success" ? "AWAITING_VERIFICATION" : "PROCESSING", providerResponse: { ...batch.providerResponse, data }, authorizedAt: new Date() } });
  await markPayrollPaidIfComplete(companyId, batch.payrollPeriodId);
  const storedStatus = connection.environment !== "live" && transferStatus === "success" ? "TEST_SUCCESS" : transferStatus === "success" ? "AWAITING_VERIFICATION" : "PROCESSING";
  return {
    batchReference: batch.batchReference,
    status: storedStatus,
    authorizationAccepted: true,
    finalStatusConfirmed: false,
    message: connection.environment === "live"
      ? "Paystack accepted the OTP and queued the transfer. This is not final payment confirmation; verify the transfer or wait for the transfer webhook."
      : "Paystack accepted the OTP for this TEST transfer. The result is simulated and does not mean real salary money was sent.",
  };
}

async function recordVerifiedTransfer(companyId, reference, data) {
  const row = await prisma.payrollDisbursement.findFirst({ where: { companyId, provider: "PAYSTACK_COMPANY", externalReference: reference } });
  if (!row) return false;
  const expectedAmountKobo = toKobo(row.amount);
  if (String(data?.reference || "") !== String(reference)
    || String(data?.currency || "").toUpperCase() !== "NGN"
    || !Number.isSafeInteger(Number(data?.amount))
    || Number(data.amount) !== expectedAmountKobo) {
    throw new AppError("Verified Paystack transfer does not match this employee's saved reference, NGN currency and exact salary amount. No payroll payment status was changed.", 409, { code: "PAYSTACK_VERIFY_AMOUNT_MISMATCH" });
  }
  const connection = await prisma.companyPaystackConnection.findUnique({ where: { companyId } });
  await updateDisbursement(row, data, reference, connection?.environment || "live", true);
  await markPayrollPaidIfComplete(companyId, row.periodId);
  return true;
}

const finalPaystackFailureStatuses = new Set(["FAILED", "REVERSED", "BLOCKED", "REJECTED", "ABANDONED"]);

function singleTransferAudit(row) {
  const previous = row?.providerResponse && typeof row.providerResponse === "object" ? row.providerResponse : {};
  const attempts = Array.isArray(previous.attempts) ? [...previous.attempts] : [];
  if (previous.lastRejectedAttempt?.reference && previous.lastRejectedAttempt?.status === "REJECTED_BEFORE_SUBMISSION") {
    attempts.push({ ...previous.lastRejectedAttempt });
  }
  if (row?.externalReference) {
    attempts.push({
      reference: row.externalReference,
      status: row.status,
      providerStatus: row.providerStatus,
      failureReason: row.failureReason || null,
      verifiedAt: row.verifiedAt?.toISOString?.() || null,
      providerResponse: previous,
    });
  }
  return { attempts, attemptNumber: attempts.length + 1 };
}

export async function submitSinglePayrollTransfer(companyId, periodId, disbursementId, userId) {
  const connection = await requiredConnection(companyId);
  const row = await prisma.payrollDisbursement.findFirst({
    where: { id: disbursementId, companyId, periodId },
    include: {
      employee: {
        select: {
          id: true, firstName: true, middleName: true, lastName: true, employeeNumber: true, email: true,
          bankAccounts: { where: { isActive: true }, orderBy: [{ isPrimary: "desc" }, { updatedAt: "desc" }] },
        },
      },
      payrollItem: { select: { id: true, netSalary: true } },
    },
  });
  if (!row) throw new AppError("Paystack payroll disbursement was not found for this company and payroll period.", 404);

  const isConfirmedFailedRetry = row.status === "FAILED" && row.provider === "PAYSTACK_COMPANY";
  const isUnsubmittedPendingRow = row.status === "PENDING" && !row.provider && !row.externalReference;
  if (!isConfirmedFailedRetry && !isUnsubmittedPendingRow) {
    throw new AppError(
      "This employee cannot be sent individually. A new transfer must still be pending without a provider reference; a retry is allowed only after Paystack has confirmed the original individual transfer failed.",
      409,
      { code: "PAYSTACK_SINGLE_RETRY_NOT_ALLOWED" },
    );
  }
  if (isConfirmedFailedRetry && (!row.verifiedAt || !finalPaystackFailureStatuses.has(String(row.providerStatus || "").toUpperCase()))) {
    throw new AppError("Paystack has not confirmed a final failure for this transfer. Refresh and reconcile its original reference before retrying.", 409, { code: "PAYSTACK_SINGLE_RETRY_UNVERIFIED" });
  }

  const period = await prisma.payrollPeriod.findFirst({
    where: { id: periodId, companyId, deletedAt: null },
    select: { id: true, status: true, isActive: true },
  });
  if (!period || !["FINALIZED", "PARTIALLY_PAID"].includes(period.status) || period.isActive === false) {
    throw new AppError("Individual salary transfers are available only for an active, finalized payroll period with outstanding payments.", 409, { code: "PAYSTACK_SINGLE_PERIOD_NOT_FINALIZED" });
  }

  if (isUnsubmittedPendingRow) {
    const periodBatches = await prisma.companyPaystackBatch.findMany({
      where: { companyId, payrollPeriodId: periodId },
      select: { providerStatus: true, providerResponse: true, transferMode: true, totalTransactions: true },
    });
    if (!isPaystackSinglePaymentSafeForPendingDisbursement(row.id, periodBatches)) {
      throw new AppError(
        "This employee may already be included in an accepted or uncertain Paystack batch. Refresh and reconcile the original batch before sending an individual transfer.",
        409,
        { code: "PAYSTACK_SINGLE_BATCH_REFERENCE_UNSAFE" },
      );
    }
  }

  if (!row.payrollItem || new Decimal(row.amount).minus(row.payrollItem.netSalary).abs().greaterThan("0.001")) {
    throw new AppError("The disbursement amount no longer matches the finalized payroll net salary. Reconcile payroll before sending this transfer.", 409, { code: "PAYSTACK_SINGLE_AMOUNT_MISMATCH" });
  }

  const selected = bankForEmployee(row.employee);
  if (selected.error) throw new AppError(selected.error, 422, { code: "PAYSTACK_SINGLE_BANK_ACCOUNT_REQUIRED" });
  const account = selected.account;
  // Do not reject a manually supplied code merely because it is absent from
  // the directory snapshot. Provider resolution below (when available) and
  // recipient creation remain authoritative and use this exact saved code.

  if (shouldResolvePaystackAccounts(connection.environment)) {
    const resolved = (await companyPaystackEndpoints.resolveAccount(connection, account.accountNumber, selected.bankCode)).data || {};
    if (String(resolved.account_number || "") !== String(account.accountNumber) || !namesCompatible(account.accountName, resolved.account_name)) {
      throw new AppError(`Paystack's current account enquiry does not match the saved employee bank details${resolved.account_name ? ` (provider name: ${resolved.account_name})` : ""}. Update the employee's bank account before sending.`, 422, { code: "PAYSTACK_SINGLE_BENEFICIARY_MISMATCH" });
    }
  }

  const amountKobo = toKobo(row.amount);
  const estimatedFee = estimatePaystackTransferFee(Number(row.amount));
  if (connection.environment === "live") {
    const currentBalance = balanceDetails(await companyPaystackEndpoints.balance(connection));
    const required = Number(new Decimal(row.amount).plus(estimatedFee).toFixed(2));
    if (currentBalance.balance < required) {
      throw new AppError("The company's Paystack balance is insufficient for this salary plus the estimated transfer fee. Fund the company Paystack account and retry.", 409, { code: "PAYSTACK_SINGLE_INSUFFICIENT_BALANCE", balance: currentBalance.balance, required: required.toFixed(2) });
    }
  }

  const employee = row.employee || {};
  const recipientCode = await getOrCreateRecipient(companyId, connection, {
    disbursementId: row.id,
    employeeId: row.employeeId,
    _bankAccountId: account.id,
    _accountNumber: account.accountNumber,
    _accountName: account.accountName,
    _bankCode: selected.bankCode,
    _email: employee.email || null,
  });
  const audit = singleTransferAudit(row);
  // Paystack recommends retrying an errored transfer request with the same
  // reference. Reuse only a reference that EMS recorded after a definitive
  // provider rejection; never mint a new reference for that same attempt.
  const lastRejectedAttempt = row.providerResponse?.lastRejectedAttempt;
  const reference = lastRejectedAttempt?.status === "REJECTED_BEFORE_SUBMISSION"
    && typeof lastRejectedAttempt.reference === "string"
    && lastRejectedAttempt.reference.startsWith("ems_")
    ? lastRejectedAttempt.reference
    : newReference();
  const singleMetadata = {
    _emsSingleTransfer: true,
    ...audit,
    ...(lastRejectedAttempt ? { lastRejectedAttempt } : {}),
    status: "SUBMITTING",
    paidFromUnsubmittedPendingRow: isUnsubmittedPendingRow,
  };

  const claim = await prisma.$transaction(async (tx) => {
    await claimPayrollFundingRoute(tx, { companyId, periodId, fundingRoute: "DIRECT_PROVIDER", provider: "PAYSTACK" });
    if (isUnsubmittedPendingRow) {
      // Recheck the provider's original batch map inside the serializable claim
      // transaction, so a concurrent batch submission cannot race this transfer.
      const latestBatches = await tx.companyPaystackBatch.findMany({
        where: { companyId, payrollPeriodId: periodId },
        select: { providerStatus: true, providerResponse: true, transferMode: true, totalTransactions: true },
      });
      if (!isPaystackSinglePaymentSafeForPendingDisbursement(row.id, latestBatches)) {
        throw new AppError("A Paystack batch now contains this employee or has an uncertain reference map. Refresh and reconcile that batch before paying individually.", 409, { code: "PAYSTACK_SINGLE_BATCH_RACE_BLOCKED" });
      }
    }
    return tx.payrollDisbursement.updateMany({
      where: isConfirmedFailedRetry
        ? {
          id: row.id, companyId, periodId, provider: "PAYSTACK_COMPANY", status: "FAILED",
          providerStatus: { in: [...finalPaystackFailureStatuses] }, verifiedAt: { not: null },
        }
        : { id: row.id, companyId, periodId, status: "PENDING", provider: null, externalReference: null },
      data: {
        fundingRoute: "DIRECT_PROVIDER",
        method: "PAYSTACK_COMPANY_DIRECT",
        provider: "PAYSTACK_COMPANY",
        status: "PROCESSING",
        providerStatus: "SUBMITTING_SINGLE",
        externalReference: reference,
        providerTransferId: null,
        providerResponse: singleMetadata,
        failureReason: null,
        paidAt: null,
        verifiedAt: null,
        updatedBy: userId,
      },
    });
  }, { isolationLevel: "Serializable" });
  if (claim.count !== 1) throw new AppError("This salary is already being submitted or its status changed. Refresh the payroll register before trying again.", 409, { code: "PAYSTACK_SINGLE_RETRY_ALREADY_CLAIMED" });

  let response;
  try {
    response = await companyPaystackEndpoints.initiateSingle(connection, {
      source: "balance", amount: amountKobo, recipient: recipientCode, reference,
      reason: `EMS salary - ${employeeName(employee)}`.slice(0, 100), currency: "NGN",
    });
    await recordTransferCapabilitySuccess(companyId, connection.environment);
  } catch (error) {
    await recordTransferCapabilityFailure(companyId, error);
    const providerMessage = String(error?.details?.providerMessage || error?.message || "Unknown provider error").trim().slice(0, 500);
    const providerCode = String(error?.code || error?.details?.code || "PAYSTACK_TRANSFER_REQUEST_FAILED").slice(0, 120);

    if (isDefinitivePaystackTransferRejection(error)) {
      const attemptedAt = new Date().toISOString();
      const lastRejectedAttempt = {
        reference,
        status: "REJECTED_BEFORE_SUBMISSION",
        providerCode,
        providerMessage,
        attemptedAt,
      };
      const restored = await prisma.payrollDisbursement.updateMany({
        where: {
          id: row.id, companyId, externalReference: reference, provider: "PAYSTACK_COMPANY",
          status: "PROCESSING", providerStatus: "SUBMITTING_SINGLE", verifiedAt: null,
        },
        data: {
          status: "PENDING",
          provider: null,
          method: row.method || "MANUAL_BANK_TRANSFER",
          providerStatus: null,
          externalReference: null,
          providerTransferId: null,
          providerResponse: {
            attempts: audit.attempts,
            attemptNumber: audit.attemptNumber,
            lastRejectedAttempt,
          },
          failureReason: `Paystack rejected this transfer before accepting it: ${providerMessage}. The employee remains pending; correct the provider issue before retrying.`.slice(0, 500),
          paidAt: null,
          verifiedAt: null,
        },
      });
      if (restored.count !== 1) {
        throw new AppError("Paystack rejected the request, but EMS could not safely restore this payroll row because its state changed. Check the saved reference in Paystack before taking further action.", 409, {
          code: "PAYSTACK_SINGLE_REJECTION_RESTORE_CONFLICT",
          details: { reference, providerCode, providerMessage },
        });
      }
      throw new AppError("Paystack rejected the individual transfer before accepting it. The employee's payroll row has been restored to Pending. Review the provider response before retrying.", 422, {
        code: "PAYSTACK_SINGLE_SUBMISSION_REJECTED",
        details: { reference, providerCode, providerMessage },
      });
    }

    await prisma.payrollDisbursement.updateMany({
      where: { id: row.id, companyId, externalReference: reference, verifiedAt: null },
      data: {
        status: "REQUIRES_REVIEW", providerStatus: "SUBMISSION_UNKNOWN",
        failureReason: "Paystack's submission response was inconclusive. Verify this exact reference in Paystack before any further retry.",
        providerResponse: {
          ...singleMetadata,
          status: "SUBMISSION_UNKNOWN",
          submissionError: providerMessage,
          submissionErrorCode: providerCode,
        },
      },
    });
    throw new AppError("Paystack's single-transfer submission outcome is uncertain. Do not submit again; refresh this exact reference first.", 502, {
      code: "PAYSTACK_SINGLE_SUBMISSION_UNKNOWN",
      details: { reference, providerCode, providerMessage },
    });
  }

  const data = response?.data || {};
  const status = paystackStatus(data);
  const requiresOtp = status === "otp";
  const storedProviderStatus = requiresOtp ? "PENDING_AUTHORIZATION" : status === "success" ? "AWAITING_VERIFICATION" : status.toUpperCase();
  const stored = await prisma.payrollDisbursement.updateMany({
    where: { id: row.id, companyId, externalReference: reference, verifiedAt: null },
    data: {
      status: "PROCESSING", providerStatus: storedProviderStatus,
      providerTransferId: data?.transfer_code ? String(data.transfer_code) : (data?.id ? String(data.id) : null),
      providerResponse: { ...data, _emsSingleTransfer: true, ...audit, ...(lastRejectedAttempt ? { lastRejectedAttempt } : {}), paidFromUnsubmittedPendingRow: isUnsubmittedPendingRow, status: storedProviderStatus },
      failureReason: null,
    },
  });
  if (stored.count !== 1) throw new AppError("Paystack transfer was submitted but the local payment record changed concurrently. Reconcile the saved Paystack reference before taking any further action.", 409, { code: "PAYSTACK_SINGLE_LOCAL_UPDATE_CONFLICT", details: { reference } });

  return {
    disbursementId: row.id, reference, status: "PROCESSING", providerStatus: storedProviderStatus,
    requiresOtp, finalStatusConfirmed: false,
    message: requiresOtp
      ? "Paystack requires an OTP to authorize this transfer. Authorization does not confirm employee credit; verify the final transfer status afterward."
      : connection.environment === "live"
        ? "Paystack accepted the transfer request. EMS will mark the salary paid only after a matching final success is verified by the API or webhook."
        : "Paystack accepted this TEST-mode transfer. TEST mode is simulated and does not mean real salary money was sent.",
  };
}

export async function authorizeSinglePayrollTransfer(companyId, disbursementId, otp) {
  const row = await prisma.payrollDisbursement.findFirst({ where: { id: disbursementId, companyId, provider: "PAYSTACK_COMPANY" } });
  if (!row || !row.externalReference || !row.providerResponse?._emsSingleTransfer) throw new AppError("Paystack individual transfer reference was not found.", 404);
  if (String(row.providerStatus || "").toUpperCase() !== "PENDING_AUTHORIZATION") throw new AppError("This individual Paystack transfer is not waiting for OTP authorization.", 409);
  if (!/^\d{4,10}$/.test(String(otp || ""))) throw new AppError("Enter the OTP sent by Paystack.", 400);
  const transferCode = row.providerResponse?.transfer_code || row.providerTransferId;
  if (!transferCode) throw new AppError("Paystack transfer code is missing. Refresh or reconcile this reference before continuing.", 409);
  const connection = await requiredConnection(companyId);
  const response = await companyPaystackEndpoints.finalizeTransfer(connection, String(transferCode), String(otp).trim());
  const data = response?.data || {};
  const status = paystackStatus(data);
  const providerStatus = status === "success" ? "AWAITING_VERIFICATION" : status.toUpperCase();
  await prisma.payrollDisbursement.updateMany({
    where: { id: row.id, companyId, externalReference: row.externalReference, status: { in: ["PROCESSING", "REQUIRES_REVIEW"] }, verifiedAt: null },
    data: { status: "PROCESSING", providerStatus, providerResponse: { ...data, _emsSingleTransfer: true, ...(row.providerResponse?.attempts ? { attempts: row.providerResponse.attempts } : {}), attemptNumber: row.providerResponse?.attemptNumber }, providerTransferId: data?.transfer_code ? String(data.transfer_code) : row.providerTransferId },
  });
  return { disbursementId: row.id, reference: row.externalReference, status: "PROCESSING", providerStatus, authorizationAccepted: true, finalStatusConfirmed: false, message: "Paystack accepted the OTP. Refresh the transfer or wait for the verified transfer webhook before treating the employee as paid." };
}

export async function refreshSinglePayrollTransfer(companyId, disbursementId) {
  const row = await prisma.payrollDisbursement.findFirst({ where: { id: disbursementId, companyId, provider: "PAYSTACK_COMPANY" } });
  if (!row || !row.externalReference || !row.providerResponse?._emsSingleTransfer) throw new AppError("Paystack individual transfer reference was not found.", 404);
  if (!["PROCESSING", "REQUIRES_REVIEW"].includes(row.status)) throw new AppError("Only an in-flight or review-required Paystack individual transfer can be refreshed.", 409);
  const connection = await requiredConnection(companyId);
  let response;
  try {
    response = await companyPaystackEndpoints.verifyTransfer(connection, row.externalReference);
  } catch (error) {
    const providerMessage = String(error?.details?.providerMessage || error?.message || "").trim().slice(0, 300);
    const providerStatus = Number(error?.details?.providerStatus || error?.statusCode || error?.response?.status || 0);
    const referenceNotFound = providerStatus === 404
      || /(?:transfer|reference).{0,60}(?:not found|does not exist)|not found/i.test(providerMessage);
    if (!referenceNotFound) throw error;

    const checkedAt = new Date().toISOString();
    const reviewMessage = "Paystack has not found this reference yet. Check the exact reference in the company's Paystack Dashboard; do not retry until the provider confirms that no transfer was created.";
    const saved = await prisma.payrollDisbursement.updateMany({
      where: {
        id: row.id, companyId, provider: "PAYSTACK_COMPANY", externalReference: row.externalReference,
        verifiedAt: null, status: { in: ["PROCESSING", "REQUIRES_REVIEW"] },
      },
      data: {
        status: "REQUIRES_REVIEW",
        providerStatus: "SUBMISSION_UNKNOWN",
        failureReason: reviewMessage,
        providerResponse: {
          ...(row.providerResponse && typeof row.providerResponse === "object" ? row.providerResponse : {}),
          lastVerificationAttempt: { checkedAt, result: "NOT_FOUND", providerMessage },
        },
      },
    });
    if (saved.count !== 1) throw new AppError("The Paystack transfer record changed while its reference was being checked. Refresh the payroll register and verify the reference again.", 409, { code: "PAYSTACK_SINGLE_VERIFY_CONFLICT" });
    return {
      disbursementId: row.id,
      reference: row.externalReference,
      status: "REQUIRES_REVIEW",
      providerStatus: "SUBMISSION_UNKNOWN",
      notFound: true,
      finalStatusConfirmed: false,
      message: reviewMessage,
    };
  }
  const data = response?.data || {};
  if (String(data.reference || "") !== String(row.externalReference) || String(data.currency || "").toUpperCase() !== "NGN" || Number(data.amount) !== toKobo(row.amount)) {
    throw new AppError("Paystack verification did not match this employee's saved transfer reference, NGN currency and exact salary amount. No payment status was changed.", 409, { code: "PAYSTACK_SINGLE_VERIFY_MISMATCH" });
  }
  await recordVerifiedTransfer(companyId, row.externalReference, data);
  const updated = await prisma.payrollDisbursement.findUnique({ where: { id: row.id }, select: { status: true, providerStatus: true, failureReason: true, verifiedAt: true } });
  return { disbursementId: row.id, reference: row.externalReference, ...updated, finalStatusConfirmed: Boolean(updated?.verifiedAt) };
}

export async function refreshBatch(companyId, batchId) {
  const batch = await prisma.companyPaystackBatch.findFirst({ where: { id: batchId, companyId } });
  if (!batch) throw new AppError("Paystack payroll batch not found.", 404);
  const connection = await requiredConnection(companyId);
  const refs = [...new Set((batch.providerResponse?._emsTransactionMap || []).map((item) => item?.reference).filter(Boolean))];
  if (!refs.length) throw new AppError("This batch has no submitted transfer references to verify.", 409, { code: "PAYSTACK_BATCH_HAS_NO_REFERENCES" });
  const rows = await prisma.payrollDisbursement.findMany({ where: { companyId, periodId: batch.payrollPeriodId, provider: "PAYSTACK_COMPANY", externalReference: { in: refs } }, select: { id: true, externalReference: true } });
  const foundReferences = new Set(rows.map((row) => row.externalReference));
  const missingResults = refs.filter((reference) => !foundReferences.has(reference)).map((reference) => ({ reference, error: "The saved payroll transfer reference no longer matches a company disbursement record. Manual reconciliation is required." }));
  // Bounded concurrency keeps large payroll reconciliations practical without flooding Paystack.
  const checkedResults = await mapWithConcurrency(rows, 4, async (row) => {
    try {
      const response = await companyPaystackEndpoints.verifyTransfer(connection, row.externalReference);
      const data = response.data || {};
      if (String(data.reference || "") !== String(row.externalReference) || String(data.currency || "").toUpperCase() !== "NGN") {
        throw new AppError("Paystack verification did not match the saved transfer reference and NGN currency.", 409, { code: "PAYSTACK_VERIFY_MISMATCH" });
      }
      await recordVerifiedTransfer(companyId, row.externalReference, data);
      return { reference: row.externalReference, status: paystackStatus(data).toUpperCase() };
    } catch (error) { return { reference: row.externalReference, error: error.message }; }
  });
  const results = [...missingResults, ...checkedResults];
  const allTerminal = results.length > 0 && results.every((item) => !item.error && ["SUCCESS", "FAILED", "REVERSED", "BLOCKED", "REJECTED", "ABANDONED"].includes(item.status));
  const allSuccess = allTerminal && results.every((item) => item.status === "SUCCESS");
  const previousResponse = batch.providerResponse && typeof batch.providerResponse === "object" ? batch.providerResponse : {};
  const hasRejectedChunk = Array.isArray(previousResponse.chunks) && previousResponse.chunks.some((chunk) => chunk?.status === "REJECTED");
  const providerStatus = results.some((item) => item.error) ? "SUBMISSION_UNKNOWN" : allSuccess ? (hasRejectedChunk ? "COMPLETED_WITH_ERRORS" : connection.environment === "live" ? "SUCCESS" : "TEST_SUCCESS") : allTerminal ? "COMPLETED_WITH_ERRORS" : "PROCESSING";
  // Preserve the original reference map and chunk audit trail so repeated refreshes remain possible.
  await prisma.companyPaystackBatch.update({ where: { id: batch.id }, data: { providerStatus, providerResponse: { ...previousResponse, verification: results, lastVerifiedAt: new Date().toISOString() }, lastCheckedAt: new Date() } });
  await markPayrollPaidIfComplete(companyId, batch.payrollPeriodId);
  return { batchReference: batch.batchReference, status: providerStatus, transfers: results };
}

export async function listBatches(companyId) {
  const rows = await prisma.companyPaystackBatch.findMany({
    where: { companyId }, orderBy: { createdAt: "desc" }, take: 25,
    select: { id: true, payrollPeriodId: true, batchReference: true, providerStatus: true, environment: true, transferMode: true, totalAmount: true, totalTransactions: true, authorizedAt: true, lastCheckedAt: true, createdAt: true, providerResponse: true },
  });
  return rows.map(({ providerResponse, ...batch }) => {
    const references = Array.isArray(providerResponse?._emsTransactionMap) ? providerResponse._emsTransactionMap : [];
    const failures = Array.isArray(providerResponse?.recipientFailures) ? providerResponse.recipientFailures : [];
    const skipped = Array.isArray(providerResponse?.skippedEmployees) ? providerResponse.skippedEmployees : [];
    const rawError = providerResponse?.error;
    const failureMessage = typeof rawError === "string" ? rawError : rawError?.message || null;
    return { ...batch, recipientFailures: failures, skippedEmployees: skipped, skippedCount: Number(providerResponse?.skippedCount ?? skipped.length), failureMessage, canVerify: references.length > 0 };
  });
}

export async function processCompanyPaystackWebhook(rawBody, signature, payload) {
  if (!String(payload?.event || "").toLowerCase().startsWith("transfer.")) return { matched: false };
  const reference = payload?.data?.reference;
  if (!reference) return { matched: false };
  const row = await prisma.payrollDisbursement.findFirst({ where: { provider: "PAYSTACK_COMPANY", externalReference: reference } });
  const withdrawal = row ? null : await prisma.walletWithdrawal.findFirst({ where: { provider: "PAYSTACK", reference } });
  if (!row && !withdrawal) return { matched: false };
  const ownerCompanyId = row?.companyId || withdrawal.companyId;
  const connection = await prisma.companyPaystackConnection.findUnique({ where: { companyId: ownerCompanyId } });
  if (!connection?.isActive) throw new AppError("Company Paystack connection is missing; cannot authenticate its transfer webhook.", 401, { code: "PAYSTACK_COMPANY_WEBHOOK_CONNECTION_MISSING" });
  const key = decryptCompanyPaystackSecret(connection.secretKeyCiphertext);
  const expected = crypto.createHmac("sha512", key).update(rawBody).digest("hex");
  const receivedBuffer = Buffer.from(String(signature || "")); const expectedBuffer = Buffer.from(expected);
  if (receivedBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(receivedBuffer, expectedBuffer)) throw new AppError("Invalid company Paystack webhook signature.", 401, { code: "PAYSTACK_COMPANY_WEBHOOK_SIGNATURE_INVALID" });
  const verified = await companyPaystackEndpoints.verifyTransfer(connection, reference);
  const data = verified.data || {};
  if (String(data.reference || "") !== String(reference) || String(data.currency || "NGN").toUpperCase() !== "NGN") throw new AppError("Paystack transfer verification did not match the webhook reference and currency.", 409, { code: "PAYSTACK_COMPANY_WEBHOOK_VERIFICATION_MISMATCH" });
  if (withdrawal) {
    const rawStatus = paystackStatus(data).toUpperCase();
    const status = rawStatus === "SUCCESS" || rawStatus === "SUCCESSFUL" ? "SUCCESSFUL" : rawStatus === "REVERSED" ? "REVERSED" : rawStatus === "FAILED" ? "FAILED" : rawStatus === "OTP" ? "AWAITING_AUTHORIZATION" : "PROCESSING";
    if (!(withdrawal.status === "REVERSED" || (withdrawal.status === "SUCCESSFUL" && status !== "REVERSED") || (withdrawal.status === "FAILED" && status !== "REVERSED"))) {
      const updated = await prisma.walletWithdrawal.update({ where: { id: withdrawal.id }, data: {
        status, providerStatus: rawStatus, providerTransferId: data.transfer_code || withdrawal.providerTransferId,
        providerResponse: { status: rawStatus, reference, transferCode: data.transfer_code || withdrawal.providerResponse?.transferCode || null, fee: data.fee ?? data.fee_charged ?? null, message: data.message || null },
        ...(Number.isFinite(Number(data.fee ?? data.fee_charged)) ? { estimatedFee: Number(data.fee ?? data.fee_charged).toFixed(2) } : {}),
        ...(status === "SUCCESSFUL" || status === "FAILED" || status === "REVERSED" ? { completedAt: new Date() } : {}),
        ...(status === "FAILED" || status === "REVERSED" ? { failureReason: String(data.message || `Paystack reported ${status.toLowerCase()}.`).slice(0, 500) } : {}),
      } });
      await prisma.auditLog.create({ data: { companyId: withdrawal.companyId, userId: null, action: status === "SUCCESSFUL" ? "APPROVE" : status === "FAILED" || status === "REVERSED" ? "REJECT" : "UPDATE", module: "wallet", resource: "withdrawal", resourceId: withdrawal.id, description: "Reconciled Paystack wallet withdrawal from a signed company webhook and transfer verification.", metadata: { provider: "PAYSTACK", reference, previousStatus: withdrawal.status, status, providerStatus: updated.providerStatus } } });
    }
    return { matched: true, received: true, processed: true, reference, status };
  }
  await recordVerifiedTransfer(row.companyId, reference, data);
  return { matched: true, received: true, processed: true, reference, status: paystackStatus(data).toUpperCase() };
}
