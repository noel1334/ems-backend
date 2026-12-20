# EMS Wallet Modernization

## Scope

This change modernizes the company internal wallet ledger, manual adjustment governance, transaction filtering, and reconciliation. It does not change Monnify or Paystack payroll disbursement services, routes, clients, authorization flows, batch submission, OTP handling, retries, or webhook processing.

## Wallet money concepts

- `GENERAL`, `PAYSTACK`, and `MONNIFY` are internal EMS ledger allocations. The `PAYSTACK` and `MONNIFY` names on these balances do not make them the providers' real disbursement balances.
- Actual provider payout balances remain provider-reported and are displayed separately.
- A successful checkout is not evidence that funds have settled into an external payout wallet.

## Manual adjustments

- Direct `/wallet/credit` and `/wallet/debit` HTTP mutations now return `409 WALLET_ADJUSTMENT_APPROVAL_REQUIRED`.
- Create a request with `POST /wallet/adjustments` (wallet MANAGE permission).
- Review requests with `GET /wallet/adjustments`.
- Approve with `POST /wallet/adjustments/:id/approve` or reject with `POST /wallet/adjustments/:id/reject`.
- A requester cannot approve or reject their own request. A debit cannot make an account balance negative.
- Manual adjustments are restricted to the GENERAL EMS internal ledger. The PAYSTACK and MONNIFY allocations are deliberately protected from this manual adjustment feature because existing payroll recovery paths still reference those balances.
- An approved adjustment creates one completed `ADJUSTMENT` ledger entry with the direction and reason recorded in metadata. The request and approval/rejection are also written to the audit log.
- Approval is performed under a database transaction and the request row plus wallet row are locked to prevent concurrent duplicate approvals.

## Ledger safeguards

- Existing shared credit/debit helper idempotency behaviour is preserved because Monnify recovery and payroll payout workflows call those helpers. The new manual adjustment workflow has separate request idempotency keys and unique ledger references.
- Refunds are ledger inflows. Adjustment direction is stored explicitly. Historical adjustment rows with no direction retain the previous consistency-check interpretation (debit).
- Transaction filtering supports CREDIT, DEBIT, REFUND, ADJUSTMENT, account, status, search, and date ranges.

## Deliberately not included

- Payroll reservations are not added to the current Monnify or Paystack payout pipelines. Integrating reservations would require changes to those disbursement lifecycles, which are outside this protected scope.
- A full accounting chart-of-accounts and historical double-entry conversion is not introduced here. That requires a separate accounting design and opening-balance reconciliation so the existing ledger is not misrepresented.
- This patch does not store provider balances as if they were EMS wallet money.

## Migration

`20261220170000_wallet_adjustment_approvals` is additive. It creates the adjustment request table and two enums, and does not change existing wallet balances, payments, payroll items, or payout records.
