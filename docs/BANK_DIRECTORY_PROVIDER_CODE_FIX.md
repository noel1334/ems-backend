# Bank directory and provider-code reliability fix

## Scope

- Paystack Nigerian bank directory now follows `meta.pageCount` and requests up to 100 rows per page, with a 100-page safety ceiling. It no longer silently stops after page 10.
- Provider rows are normalised and deduplicated by institution for selection. OPay and Moniepoint naming variants are canonicalised by the existing bank-name normaliser.
- Flutterwave bank parsing uses `code` only. Its internal `id` is never substituted for the transfer bank code, and mobile-money/wallet rows are excluded when provider type is supplied.
- Paystack, Flutterwave and Monnify codes remain independent. No provider code is inferred from another provider.
- Manual Paystack and Flutterwave codes are accepted when they pass safe identifier validation. A code absent from the directory is marked as manually supplied in validation metadata and is not represented as provider-verified.
- Paystack/Flutterwave account resolution sends the exact saved code to the selected provider. Provider resolution/recipient/transfer acceptance remains authoritative.
- Company-specific Paystack bank directory listing now paginates all pages and deduplicates display rows. Company Paystack payroll no longer rejects a code solely because a directory snapshot omitted it; provider account resolution remains the live check when supported.
- The employee bank editor now exposes manual Paystack and Flutterwave code fields and Verify actions for both providers.

## Safety

No OPay or Moniepoint codes are hardcoded or guessed. Their values are taken from the live provider-specific directory. If a provider omits an institution, an administrator can enter the exact code supplied by that provider and verify the account before payout. An unverified manual code may still be rejected by the provider during resolution or transfer preparation.

## Database

No schema or employee bank data is changed. The accompanying Prisma migration is intentionally a no-op deployment marker.
