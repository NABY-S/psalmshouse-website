# Consultation booking deployment

## Files and integration points

New files:

- `book-consultation.html`, `assets/css/consultation.css`, `assets/js/consultation.js`
- `cancel-consultation.html`, `assets/js/cancel-consultation.js`
- `supabase/migrations/20261212000000_check_legacy_consultation_history.sql`
- `supabase/migrations/20261212000100_consultation_bookings.sql`
- `supabase/migrations/20261212000200_grant_service_role_users_select.sql`
- `supabase/migration-history/` for the two original migration files
- `supabase/reconcile-consultation-history.sql` for reviewed legacy history reconciliation
- `supabase/migrations/20261212181000_consultation_client_cancellation.sql`
- `supabase/functions/consultation-api/index.ts`
- `vercel.json` for the extensionless public route

Extended existing files:

- Public navigation and homepage/contact calls to action
- `admin/admin.js` and `admin/admin.css` for the manager-only dashboard section
- `supabase/config.toml` to register the edge function

The existing Supabase sign-in flow and `users` role table remain unchanged. `super_admin` and `event_admin` can manage bookings; editors cannot access the consultation dashboard or API.

## 1. Preserve the existing database

The original consultation and service-role grant files shared version
`20261212`. Their unchanged contents and original filenames are preserved in
`migration-history/`; their executable copies have unique 14-digit versions.
The preceding guard prevents replay when legacy history or unrecorded
consultation tables or functions are present. An existing database is not reconciled merely
by updating these files.

Before any existing database is migrated, inspect its migration history and
consultation objects, take a tested backup, and rehearse on a restored copy.
`reconcile-consultation-history.sql` is a separate, manually approved transaction,
not an automated migration. It supports a legacy `20261212` row recording either
archived file with statements matching Supabase CLI 3.4.0, or already-reconciled
history. It independently checks the original SQL effects and direct service-role
SELECT grant; it never creates that grant or changes consultation data, objects,
or permissions. It preserves recorded statements and changes only migration
history when all checks pass. Its strict catalog reference was generated from the
archived SQL on PostgreSQL 17; changed schema, seed data, catalog formatting,
missing grants, or ambiguous history cause it to abort for individual review.
Run only during a maintenance window. Do not use `--include-all` to bypass this
process.

On an existing installation, **do not rerun** the consultation SQL or drop,
recreate, or replace its tables, functions, triggers, policies, or booking data.
The public booking API uses the existing `consultation_types`,
`consultation_settings`, `consultation_availability`, `consultation_bookings`,
and `consultation_rate_limits` objects.

The original migration is retained as historical project context; do not rerun
it. Client self-cancellation requires the separate additive migration
`migrations/20261212181000_consultation_client_cancellation.sql`. Review and apply
that migration once before deploying the updated Edge Function. It stores only
a SHA-256 cancellation-token hash and adds service-role-only functions to save
the new booking and hash atomically and to atomically cancel eligible bookings.
It does not delete calendar events or meeting links.

Public booking submissions and slot availability go through the Edge Function; anonymous users are not granted direct booking-table access. Keep the service-role key exclusively in Supabase Edge Function secrets.

## 2. Configure and deploy the Edge Function

In Supabase Function secrets, set:

- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`
- `PUBLIC_API_KEY` (the Supabase publishable/anon key)
- `ALLOWED_ORIGINS` (optional comma-separated exact origins for local development and approved previews)
- `RESEND_API_KEY`
- `EMAIL_FROM` (a sender address verified in Resend)

The production origins `https://www.psalmshouse.com` and `https://psalmshouse.com`, and the GitHub Pages origin `https://naby-s.github.io`, are allowed by default. For GitHub Pages project sites, the repository path is not part of the origin. `ALLOWED_ORIGINS` is an optional comma-separated list of additional exact origins. Each entry must include its scheme and, when applicable, port; entries must not include paths, wildcards, or the `null` origin. Do not add spaces around commas. For example:

```sh
supabase secrets set --remote=YOUR_PROJECT_REF 'ALLOWED_ORIGINS=http://localhost:8780,http://127.0.0.1:8780,https://your-preview.example.com'
```

Replace the example origins with the exact local and preview origins you use. This command updates only the `ALLOWED_ORIGINS` function secret; it does not change database records or deploy the function. The older `ALLOWED_ORIGIN` secret remains supported as one additional origin.

Run a local static server from the repository root with `python3 -m http.server 8780`, then open `http://localhost:8780/book-consultation.html`. The frontend uses the public Supabase URL and publishable key in `assets/js/config.js`; these are not service-role credentials. This static site uses the same Supabase project in local and production environments, so no Vercel environment variables are required for its client configuration. Keep all service and provider secrets in Supabase Function secrets, never in Vercel's public build variables or frontend files.

After configuring and verifying the required function secrets in the Supabase dashboard (or CLI), deploy only this function with the Supabase CLI:

```sh
supabase functions deploy consultation-api --remote=YOUR_PROJECT_REF
```

`YOUR_PROJECT_REF` is the project reference from the Supabase project URL. These commands require the Supabase CLI to be authenticated (`supabase login`). Never put function secrets in `assets/js/config.js`, `admin/config.js`, or other public files. No command has been run as part of these repository changes.

## 3. Optional Google Calendar and Meet

Booking and manual approval work without Google Calendar. To enable automatic calendar events and Meet links:

1. Enable the Google Calendar API in a Google Cloud project.
2. Create an OAuth client and authorize access to the intended calendar with offline access and the Calendar events scope.
3. Store the resulting OAuth client ID, client secret, and refresh token as Supabase function secrets: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_REFRESH_TOKEN`.
4. Optionally set `GOOGLE_CALENDAR_ID`; it defaults to `primary`.
5. Redeploy the function and approve a test booking.

Google credentials and refresh tokens are read only by the server-side function. Calendar failure does not expose credentials or grant approval to an unapproved request; manual review remains required.

## 4. Deploy the site and email

Deploy the static site from the repository root to Vercel. The root
`vercel.json` maps `/book-consultation` to `book-consultation.html`; the booking
HTML, its CSS and JavaScript, `cancel-consultation.html`,
`assets/js/cancel-consultation.js`, and `assets/js/config.js` must all be
included in the deployment.

If `/book-consultation` returns Vercel's `404: NOT_FOUND`, verify that the
Vercel project's **Root Directory** is the repository root, confirm the
deployment includes `book-consultation.html` and `vercel.json`, and redeploy the
latest commit. The existing Supabase API can return consultation types and
availability even while a stale or misconfigured Vercel deployment is missing
the public page.

For local or preview-domain testing, add each exact origin to the
`ALLOWED_ORIGINS` Supabase Function secret and redeploy the function. Do not use
a wildcard or the `null` origin.

The function URL is derived from the existing public Supabase configuration.

Verify the sender domain in Resend and set the matching `EMAIL_FROM`. The client
receives a pending acknowledgement on submission, then a separate email when a
manager approves, reschedules or cancels. The initial acknowledgement includes
a one-time `Cancel My Consultation` link. Administrators receive a new-request
notice and cancellation/reschedule notices, including client self-cancellations.

## 5. Admin access

Sign into the existing `/admin/` dashboard as a `super_admin` or `event_admin`. The Consultations navigation entry allows managers to:

- Filter requests by status and Accra date.
- Approve, reject, reschedule, cancel or complete appointments.
- Set a meeting URL and private notes.
- Add or edit consultation types.
- Configure weekly hours, date overrides, notice period, booking window, buffer, and the notification email.

The Edge Function verifies the Supabase access token against Auth and checks the active role in `public.users` for every management request. The database RLS policies independently restrict direct authenticated access to managers.

## 6. Verification checklist

1. Check `/book-consultation` loads over HTTPS and the four consultation types appear.
2. Select a type and month; only available days should be enabled. Check slots are labelled in Africa/Accra.
3. Submit a test request and verify its `pending` row and acknowledgement/admin emails.
4. Submit another request for an overlapping slot and verify it is rejected.
5. As `event_admin`, approve the request and verify `confirmed` status and client email.
6. With Google configured, verify the stored calendar event ID and Meet URL. Without Google configured, verify manual approval still works.
7. Verify reschedule/cancel notifications, private notes, settings and date/status filters.
8. Test self-cancellation with pending and confirmed bookings, and verify invalid/reused tokens, completed/cancelled bookings, and bookings at or past their start time are rejected. Confirm the client and administrator notices; verify no Calendar event is deleted.
9. Sign in as an editor and verify the Consultations navigation item is absent and direct API requests are denied.
10. Check Vercel deployment logs and Supabase Edge Function logs for delivery/configuration failures.
