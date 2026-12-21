# Provider-backed company wallet payouts — Phase 1

This phase adds a secure company payout destination profile, live provider payout-source balances, and a separate provider-backed withdrawal workflow.

## Accounting boundary

- `Wallet` and `WalletLedgerEntry` remain the EMS internal accounting ledger. The GENERAL/PAYSTACK/MONNIFY allocations are not bank accounts and are not provider transfer balances.
- Monnify withdrawals use the live disbursement wallet balance from the company's `CompanyMonnifyConnection`.
- Paystack withdrawals use the live NGN balance from the company's `CompanyPaystackConnection`.
- Flutterwave withdrawals use the company's PSA payout subaccount and pass its `account_reference` as `debit_subaccount`.
- This module does not debit the EMS internal ledger. It must not create provider funds or imply that a payment checkout has settled to a payout balance.

## New endpoints

All endpoints are under `/api/v1/wallet/payouts` and use the existing `wallet.wallet` permission.

- `GET /sources` — live Monnify, Paystack and Flutterwave PSA balances, with unresolved withdrawal reservations.
- `GET /bank-account` — masked saved company payout bank details.
- `PUT /bank-account` — encrypt and save company payout bank details plus provider-specific bank codes.
- `GET /banks?provider=MONNIFY|PAYSTACK|FLUTTERWAVE` — return that provider's own bank directory. Codes are never shared between providers.
- `GET /withdrawals` — company-scoped withdrawal history.
- `POST /withdrawals` — create a request after fresh provider name enquiry. Request stays pending until a different authorized user approves it.
- `POST /withdrawals/:id/approve` — maker-checker approval and provider submission.
- `POST /withdrawals/:id/reject` — reject a pending request with a reason.
- `POST /withdrawals/:id/authorize` — submit Monnify or Paystack OTP where required.
- `POST /withdrawals/:id/refresh` — query the provider for the exact transfer reference/ID and reconcile its status.

## Safety properties

- Destination account numbers are AES-256-GCM encrypted at rest. The API only returns the last four digits.
- The encryption key uses `PAYMENT_CREDENTIALS_ENCRYPTION_KEY`, falling back to the existing `MONNIFY_CREDENTIALS_ENCRYPTION_KEY`. Do not rotate this key without an account-data re-encryption plan.
- Every request has a company-scoped idempotency key and a unique provider reference.
- Withdrawal requests require a different user to approve; the requester cannot approve or reject their own request.
- Approval checks the live provider balance and reserves funds for unresolved requests. A PostgreSQL advisory transaction lock serializes approvals per company/provider.
- A network timeout or uncertain provider response is recorded as `REQUIRES_REVIEW`; do not retry with a new reference. Refresh the same reference first.
- Provider submission acceptance is not treated as final success. Processing transfers must be refreshed until the provider reports a terminal state.
- Provider responses are sanitized before storage; full destination account numbers are not copied into provider-response JSON.
- All create, approval, rejection, OTP and reconciliation actions are audited.
- Existing payroll payout services and their routes are not modified. The new wallet withdrawal workflow is separate from payroll.

## Provider prerequisites

- Monnify: disbursement access must be enabled and live server IPs whitelisted by Monnify. OTP authorization remains supported.
- Paystack: the connected company account must be a Registered Business with Transfers enabled and a funded Paystack Balance. This uses the company's own secret key, not the EMS platform key.
- Flutterwave: the company PSA payout wallet and its static account must be created. The Flutterwave API must be live-enabled for the account. Transfers debit that PSA using `debit_subaccount`.

## Migration

`prisma/migrations/20261221100000_company_payout_profiles/migration.sql` creates only the new company payout bank profile and wallet withdrawal tables/status enum. It does not change existing wallet balances, payment records, payroll records or provider connections.
