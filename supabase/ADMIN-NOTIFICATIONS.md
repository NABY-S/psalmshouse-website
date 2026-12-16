# Admin notifications and cookie consent

## Database and Edge Function

After the existing `schema.sql` and consultation migrations are applied, run
`migrations/20261215170000_admin_notifications_and_contact_enquiries.sql` once
in the Supabase SQL Editor. It creates manager-scoped contact enquiry and
notification tables, per-user read state, rate limiting, and database triggers
for successful consultation bookings and delivered contact enquiries.

Deploy only the new `contact-api` Edge Function after applying the migration.
The function forwards contact form submissions through the existing FormSubmit
delivery service, then marks the enquiry delivered so the database can create
manager notifications. A failed delivery creates a system notification for
active super administrators when the database is available. The Supabase
service-role key remains server-side.

Notifications are scoped to active `super_admin` and `event_admin` accounts by
RLS. Read state belongs to each administrator. The dashboard subscribes to
Supabase Realtime and refreshes periodically as a fallback.

## Cookie preferences

The public site stores a visitor's accept/decline choice in browser local
storage for 180 days. The policy-version constant is in
`assets/js/main.js`; increment it after a material cookie-policy change so
visitors are prompted again. There are currently no analytics or Google Tag
Manager scripts in the site. The consent code does not load analytics; it
publishes the accepted analytics preference for any future consent-gated
integration.
