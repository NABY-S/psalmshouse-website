# Consultation booking deployment

## Files and integration points

New files:

- `book-consultation.html`, `assets/css/consultation.css`, `assets/js/consultation.js`
- `supabase/migrations/20261212_consultation_bookings.sql`
- `supabase/functions/consultation-api/index.ts`
- `vercel.json` for the extensionless public route

Extended existing files:

- Public navigation and homepage/contact calls to action
- `admin/admin.js` and `admin/admin.css` for the manager-only dashboard section
- `supabase/config.toml` to register the edge function

The existing Supabase sign-in flow and `users` role table remain unchanged. `super_admin` and `event_admin` can manage bookings; editors cannot access the consultation dashboard or API.

## 1. Apply the database migration

Back up the Supabase project, then run `migrations/20261212_consultation_bookings.sql` in the Supabase SQL Editor. It creates the consultation tables, indexes, policies and RPCs, and seeds the four requested consultation types plus weekday hours of 09:00–17:00 in Africa/Accra. Adjust those initial hours in the admin dashboard after deployment.

Public booking submissions and slot availability go through the Edge Function; anonymous users are not granted direct booking-table access. Keep the service-role key exclusively in Supabase Edge Function secrets.

## 2. Configure and deploy the Edge Function

In Supabase Function secrets, set:

- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`
- `PUBLIC_API_KEY` (the Supabase publishable/anon key)
- `RESEND_API_KEY`
- `EMAIL_FROM` (a sender address verified in Resend)

The function accepts requests from `https://www.psalmshouse.com` and `https://psalmshouse.com`. If you use another preview domain, set `ALLOWED_ORIGIN` to that exact origin before testing there.

Deploy with the Supabase CLI:

```sh
supabase functions deploy consultation-api --project-ref YOUR_PROJECT_REF
```

Set the project URL and secrets through the Supabase dashboard or `supabase secrets set`. Never put function secrets in `assets/js/config.js`, `admin/config.js`, or other public files.

## 3. Optional Google Calendar and Meet

Booking and manual approval work without Google Calendar. To enable automatic calendar events and Meet links:

1. Enable the Google Calendar API in a Google Cloud project.
2. Create an OAuth client and authorize access to the intended calendar with offline access and the Calendar events scope.
3. Store the resulting OAuth client ID, client secret, and refresh token as Supabase function secrets: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_REFRESH_TOKEN`.
4. Optionally set `GOOGLE_CALENDAR_ID`; it defaults to `primary`.
5. Redeploy the function and approve a test booking.

Google credentials and refresh tokens are read only by the server-side function. Calendar failure does not expose credentials or grant approval to an unapproved request; manual review remains required.

## 4. Deploy the site and email

Deploy the static site to Vercel as usual. `vercel.json` maps `/book-consultation` to the static booking page. The function URL is derived from the existing public Supabase configuration.

Verify the sender domain in Resend and set the matching `EMAIL_FROM`. The client receives a pending acknowledgement on submission, then a separate email when a manager approves, reschedules or cancels. Administrators receive a new-request notice and cancellation/reschedule notices.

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
8. Sign in as an editor and verify the Consultations navigation item is absent and direct API requests are denied.
9. Check Vercel deployment logs and Supabase Edge Function logs for delivery/configuration failures.
