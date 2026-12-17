# Company logo and future subdomain preparation

- Company logos are stored in the existing `SUPABASE_DOCUMENT_BUCKET` (currently `employee-documents`). No bucket is created or renamed.
- Objects use the tenant-scoped path `<companyId>/company-logo/<uuid>.<ext>`.
- Only JPG, PNG and WEBP are accepted; maximum upload size is 2 MB and file signatures are validated.
- The database stores only `Company.logoStorageKey`; API responses expose a short-lived signed `logoUrl`, not the storage key.
- Upload/delete routes require an authenticated tenant and either the tenant's COMPANY_ADMIN role or an explicit `company.company.UPDATE` permission. Tenant ID is taken from the verified session context.
- The existing unique `Company.slug` field is retained for future wildcard subdomain routing. This change does not activate DNS, wildcard domains, or tenant routing by host.

Apply through the existing Render `prestart` migration deployment. Verify the configured `SUPABASE_DOCUMENT_BUCKET` points to the already-existing bucket and that the backend service role can upload, sign, and delete objects there. No new Supabase bucket is required.
