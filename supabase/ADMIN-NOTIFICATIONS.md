# Admin notifications and cookie consent

## Database and Edge Function

For a new database with no existing contact enquiry or notification tables,
apply `schema.sql` and the consultation migrations before
`migrations/20261215170000_admin_notifications_and_contact_enquiries.sql`.
The original migration creates manager-scoped tables, per-user read state,
rate limiting, and notification triggers. If either table already exists,
inspect its schema and migration history before attempting that migration.

For databases where that migration has already been applied, review and apply
`migrations/20261219220000_repair_admin_notifications_and_contact_enquiries.sql`
after taking a backup and testing against a copy of the database. The repair
preserves existing columns and records, maps legacy notification user IDs via
`users.authentication_id`, and fills empty notification descriptions and
default links from retained legacy fields where available. It aborts the
transaction if recipients cannot be mapped, existing data violates required
constraints, or unknown policies, notification/contact triggers, or mandatory
insert columns need review. It does not change the consultation booking or
authentication functions or their triggers. Values overwritten by an earlier
execution cannot necessarily be recovered without a backup.

A forward migration cannot fix an earlier migration that fails before it runs.
If the original migration has not succeeded, do not mark it as applied or run
the repair blindly: inspect the target schema and migration history first. The
repair requires the original functions and notification triggers to exist.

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
