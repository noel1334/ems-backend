# Company Paystack onboarding and transfer eligibility

## Account ownership

Each employer must connect its own Paystack account. EMS stores one encrypted company secret key per company. Do not use an individual developer's account as a pooled payout account for unrelated employers.

## Connection test versus transfer eligibility

`GET /balance` verifies API connectivity and reads the company's NGN balance. It does not establish that Paystack has enabled Transfers for the account. EMS reports `UNKNOWN` until a transfer request is accepted or Paystack returns the explicit Starter Business third-party-payout restriction. A TEST transfer acceptance is recorded as `TEST_ACCEPTED` and does not prove LIVE eligibility.

When Paystack returns the Starter Business third-party payout restriction, EMS records `RESTRICTED`, displays the provider-specific explanation and does not recommend repeated retries. The employer must contact Paystack and meet Paystack's own eligibility requirements.

## Webhook

Configure the deployed backend URL ending in `/api/v1/payments/webhooks/paystack` in the company's Paystack Dashboard. The backend verifies the signature using that company's connected secret key and verifies the transfer reference before updating payroll.

## Credential encryption

Configure `PAYMENT_CREDENTIALS_ENCRYPTION_KEY` in Render as a 32-byte key encoded as 64 hexadecimal characters or base64. Keep it stable. The existing `MONNIFY_CREDENTIALS_ENCRYPTION_KEY` remains a fallback for backward compatibility; do not rotate or remove it until existing encrypted credentials have been migrated and verified.

## Approval limitation

The current Paystack payroll route requires the existing payroll `APPROVE` permission, but it does not enforce a distinct preparer and approver identity. This must not be represented as maker-checker approval. A separate approval state and policy should be implemented only after the EMS company role/approval rules are agreed and tested. Paystack's Transfer Approval URL callback is also not implemented; do not configure it for this integration.
