PsalmsHouse Consultancy website
===============================
Upload the contents of this folder to your web host (index.html must sit at the root).

Pages: index.html (Home) | about.html (#who-we-are, #why-choose-us, #our-team) | services.html | contact.html

CONTACT FORM
- Sends to info@psalmshouse.com through FormSubmit (free, no server needed).
- The site must be live on a real domain. The very first submission sends an activation
  email to that address; click "Activate" once, then every message is delivered.
- To change the recipient, edit FORM_RECIPIENT at the top of assets/js/main.js.

HERO SLIDESHOW
- The home hero cycles through assets/img/hero-1.jpg, hero-2.jpg, hero-3.jpg. Replace those files to change the slides.

IMAGES (assets/img) - swap any file, keep the same name
- coverheader, whychooseus, chooseus, insolvency were converted from PNG to .webp for speed.

EVENTS & PROGRAMS + ADMIN DASHBOARD (new)
- Navigation: "Consulting" (replaces "Services") has a drop-down with Services and Events & Programs.
- Public pages: events.html (list, search, filters, grid/list) and event.html?e=<slug> (details).
- Admin dashboard: admin/index.html (deploy as https://admin.psalmshouse.com, pointing the subdomain at the admin folder).
- Both run in DEMO mode (sample events stored in the browser) until you connect a database:
  1. Create a free Supabase project, run supabase/schema.sql in its SQL Editor.
  2. Put the Project URL and anon key in assets/js/config.js AND admin/config.js; set DEMO to false.
  3. Create the first Super Administrator in Supabase Auth, then add a matching row in the users table (role super_admin).
- Never put the service-role key in these files.
- Event registration: visitors register on each event page. Free events are confirmed immediately; paid events use Paystack and the admin Registrations page shows attendee/payment status.
- To enable live registration, rerun supabase/schema.sql, install/link the Supabase CLI, then deploy the functions:
  supabase functions deploy register-event
  supabase functions deploy verify-payment
  supabase functions deploy paystack-webhook
- Supabase provides SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY to Edge Functions. Set these additional function secrets (never add them to website JavaScript):
  PUBLIC_API_KEY (same public/anon key used in assets/js/config.js), ALLOWED_ORIGIN
  (for example https://www.psalmshouse.com), PAYSTACK_SECRET_KEY, RESEND_API_KEY,
  and EMAIL_FROM (a sender address verified with Resend).
- To enable confirmation emails, create a Resend account, add and verify the psalmshouse.com
  sending domain in Resend, and publish the DNS records Resend provides with the domain host.
  Then create a Resend API key and set RESEND_API_KEY and EMAIL_FROM as Supabase Edge Function
  secrets. The existing RESEND_KEY name is also accepted. EMAIL_FROM must use the verified
  domain (for example, PsalmsHouse <events@psalmshouse.com>).
  Never put the Resend API key in website JavaScript or share it in chat. Supabase makes updated
  secrets available to deployed functions without a redeploy. Until this is done, registrations
  are saved but confirmation emails cannot be delivered.
- Add the deployed paystack-webhook URL to Paystack's webhook settings:
  https://<project-ref>.supabase.co/functions/v1/paystack-webhook
- Use Paystack test keys for test payments and live keys after enabling live payments. Confirmation emails need a verified sender domain in Resend.
- Google Calendar sync (PRD phase 2) is not built yet; the Calendar page is a placeholder.
