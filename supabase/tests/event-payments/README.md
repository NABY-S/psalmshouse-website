# Event payment database tests

These tests run entirely locally. Node.js 25 was used for validation.

```sh
npm ci --prefix supabase/tests/event-payments --ignore-scripts
npm test --prefix supabase/tests/event-payments
```

The suite uses PGlite with the repository's baseline schema and migrations,
temporary PostgreSQL 17 clusters for real concurrent transactions and migration
history, and mocked Edge Function network responses. If the Supabase CLI is
available, a local-only test also exercises fresh and reconciled legacy migration
histories through the CLI; otherwise that test is skipped. TypeScript checks use a small local declaration
for the Deno APIs used here, not Deno's complete type definitions. The suite
starts no production services and needs no merchant credentials. The embedded
cluster uses a temporary directory, a
random local password and a loopback-only listener, and is stopped and removed
after the test. The tests omit the baseline `pgcrypto` extension statement:
the test databases provide `gen_random_uuid()` directly.

These tests do not establish the production schema, Supabase's exact grants or
deployed function versions. They do not test real Paystack, Resend, or Deno
runtime behavior.

## Migration safety

The isolated tests initialize an empty database with `supabase/schema.sql`, then
execute the migration SQL in this dependency order:

1. `20261212000000_check_legacy_consultation_history.sql`
2. `20261212000100_consultation_bookings.sql`
3. `20261212000200_grant_service_role_users_select.sql`
4. `20261212181000_consultation_client_cancellation.sql`
5. `20261215170000_admin_notifications_and_contact_enquiries.sql`
6. `20261219220000_repair_admin_notifications_and_contact_enquiries.sql`
7. `20261219233000_event_payment_foundations.sql`
8. `20261219233100_event_payment_reservations.sql`
9. `20261219233200_event_payment_refunds.sql`
10. `20261219233300_event_payment_verification.sql`
11. `20261219233400_event_payment_returns.sql`

The original files with duplicate version `20261212` are preserved unchanged in
`supabase/migration-history/`. The isolated CLI test confirms that a fresh
database installs the uniquely versioned sequence and that both supported legacy
history variants can be reconciled without replaying consultation SQL or changing
permissions. The script rechecks the original effects and grant even for already
reconciled history, and rejects altered effects or missing grants. These tests do
not establish any existing database's actual history. The guard blocks unreconciled
legacy history and unrecorded consultation tables or functions. Follow the backup, review,
and manual reconciliation instructions in `supabase/CONSULTATION-BOOKING.md`.

`supabase/inspect-migration-state.sql` is a separate read-only inventory. Its
markers identify missing or present objects, not proof that a migration ran.
Compare its catalog definitions with an isolated reference built from the same
PostgreSQL version and the complete ordered migrations. In particular, the
notification repair supersedes definitions from the earlier notification
migration; current definitions cannot prove both historical operations ran.
The inventory never changes data or history. The existing guarded
`supabase/reconcile-consultation-history.sql` remains a separate transaction
and refuses customized original seeds or settings. Do not relax it or mark
unrecorded versions without independently verifying all effects.

This test sequence is not an automated migration plan for an existing database.
`supabase/schema.sql` is the baseline; the four payment-ledger migrations and
the return-session migration are required for the complete payment workflow.
Re-running the baseline after the ledger migrations must preserve the migrated
registration function. The suite checks this.

The foundations migration stops before making changes when existing payment
references, amounts, currencies, payer details, or event identities are missing
or duplicate. The reservations migration checks again and backfills its ledger
in one transaction; it does not fabricate missing financial details. The payment
migrations are separate transactions, however, so a later migration failure
does not undo earlier ones. Existing payment functions must be updated in a
coordinated maintenance window; do not deploy these draft migrations on their
own. Actual database preflight, a tested backup and staging rehearsal remain
necessary before any deployment.

## Refunds

The `refund-event` function authenticates the caller and requires an active
`super_admin`; the existing database routine checks the role again. Its
service-role-only routines retain the request and status-change audit history.
Before submission, the function checks the Paystack transaction against the
verified ledger and its configured environment. It uses a unique refund
reference and checks Paystack's refund details before recording a status.
Signed refund webhooks trigger the same provider lookup; the webhook payload
alone never establishes a refund's status. Pending and failed refunds leave
tickets unchanged; only a processed full refund invalidates them.

The registration dashboard retains an interrupted request in session storage
and retries it with the same reference. A recorded unresolved request can also
be refreshed by a super administrator. A missing or ambiguous provider result,
including an unconfirmed submission or rejection without a matching refund
record, remains unresolved; investigate it with the provider before starting
another refund. A `needs_attention` refund requires the provider's customer
details workflow; this dashboard does not collect bank details.

The tests mock all provider and authentication requests and exercise the real
refund database routines in an isolated database. They do not prove the
deployed endpoint, Paystack responses, webhook delivery, or credentials work
with a real service.

## Protected payment return

GitHub Pages remains the frontend. Paystack returns to
`PAYMENT_CALLBACK_ORIGIN/api/payment-callback` on a separate server host, not
to GitHub Pages. That route creates a 15-minute, per-flow HttpOnly cookie and a
service-role-only return session bound to the existing payment ledger, then
redirects to its own clean return page. The return page calls the existing
`verify-payment` function and links back to the GitHub Pages project path; it
never includes GTM. Retries reuse the same cookie, so an interrupted response
can be retried without rotating away the browser's credential. The flow ID is
not the payment reference or cookie secret. A valid flow and cookie may be
retried until expiry; authorization is bound to the cookie digest, and payment
verification remains idempotent. Expired sessions are rejected and are deleted
when a later callback is initialized.

Configure these only in the intended environment:

- Supabase Edge Function secrets: existing `SUPABASE_URL`,
  `SUPABASE_SERVICE_ROLE_KEY`, `PUBLIC_API_KEY`, `ALLOWED_ORIGIN`, and
  `PAYSTACK_SECRET_KEY`; add `PAYMENT_CALLBACK_ORIGIN`, the exact HTTPS origin
  of the server host without a path. Add that same origin to the existing
  comma-separated `ALLOWED_ORIGINS` list, preserving other entries. GitHub
  Pages' `https://naby-s.github.io` origin is allowed without the project path.
  Exact origins only: no wildcard, path, credentials, query, or fragment.
- Server-host environment: `PAYMENT_CALLBACK_ORIGIN` with the same exact HTTPS
  origin, plus server-only `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and
  `PUBLIC_API_KEY` for the same Supabase environment. Never expose the service
  key to browser code.

No callback host is assumed. Paid registration fails before reserving a place
if `PAYMENT_CALLBACK_ORIGIN` is absent, invalid, or a GitHub Pages origin;
free registration does not require it. Configure and test these variables in
an isolated staging environment before any production change.

Before any deployment, verify Vercel's route precedence and query forwarding,
cookie behavior, expiry, concurrent and interrupted retries, and actual Supabase
and Paystack test-mode results. The original callback request necessarily
contains the reference: hosting, CDN, monitoring and error-reporting systems
must be configured and verified to redact it. Application code cannot guarantee
platform log redaction. Static hosts such as GitHub Pages do not execute the
Vercel routes, so they cannot provide this server-side callback protection.
