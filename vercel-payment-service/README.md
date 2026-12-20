# PsalmsHouse payment return service

This folder is a standalone Vercel project, not the GitHub Pages website. It
contains copies of the existing Node.js callback handlers and return script;
it has no npm dependencies. Keep those copies synchronized with the original
payment implementation and run the isolation tests when either changes.

## Project setup (after approval)

1. Create a separate Vercel project named `psalmshouse-payments` connected to
   this repository. Select **Root Directory: `vercel-payment-service`**.
   Do not change the existing website or admin projects. Avoid enabling
   automatic production deployments before review.
2. Select the **Other** framework preset, a supported Node.js version (22.x
   or newer), and Vercel's default install, build and output settings. There is
   no build command or package install required. Vercel should discover
   `api/payment-callback.js` and `api/payment-return.js` as Node functions and
   serve `payment-return.html` and its script as static files.
3. Configure the variables below for the intended environment using the
   provider's secret management. After a separately approved deployment, obtain
   the HTTPS origin from the Vercel project's deployment/domain details. Use
   a stable origin for the environment: preview URLs with a different origin
   will fail the same-origin check unless configured consistently.
4. The callback endpoint is that origin plus `/api/payment-callback`. Configure
   the same origin in the corresponding Supabase environment as described
   below; `register-event` constructs the endpoint itself. Never use a GitHub
   Pages URL as the callback origin.

Do not treat this configuration as proof of deployment or runtime behavior.
Confirm the actual Vercel route precedence, query forwarding, static-file
serving, security headers, cookie handling and timeouts in an isolated
environment before use.

## Environment variables

On the **Vercel service**, set:

| Name | Purpose |
| --- | --- |
| `PAYMENT_CALLBACK_ORIGIN` | Exact HTTPS origin of this service, without path, query, credentials or fragment. |
| `SUPABASE_URL` | Exact HTTPS origin of the corresponding Supabase project. |
| `SUPABASE_SERVICE_ROLE_KEY` | Server-only key used for the return-session RPCs. |
| `PUBLIC_API_KEY` | Public API key for the same project, used to call `verify-payment`. |

These are server environment variables, never browser variables. The service
does **not** need `PAYSTACK_SECRET_KEY`; do not add it here. No keys belong in
source files or logs.

The corresponding **Supabase Edge Function** environment requires its existing
`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `PUBLIC_API_KEY`, `ALLOWED_ORIGIN`
and `PAYSTACK_SECRET_KEY`. Set `PAYMENT_CALLBACK_ORIGIN` to the same exact
service origin and add it to the comma-separated `ALLOWED_ORIGINS`, preserving
any existing approved origins. The GitHub Pages origin
`https://naby-s.github.io` is already allowed by the shared registration code.
`RESEND_API_KEY` or `RESEND_KEY`, and `EMAIL_FROM`, are relevant to confirmation
email delivery. Review the existing function configuration before changes.

The matching database must already contain the reviewed payment ledger and
return-session routines, with the expected grants, and the matching Supabase
functions must be deployed. Existing migration-history ambiguity must be
resolved safely before any production migration. This preparation does not
change or verify a remote project.

## Flow and security

The GitHub Pages event page calls the Supabase `register-event` function.
Paystack redirects the customer to this service's callback, which exchanges the
reference for an independent, 15-minute server-side flow and a Secure,
HttpOnly, SameSite=Lax `__Host-` cookie. It redirects to the service's own
return page; that page calls `/api/payment-return` with same-origin credentials
and links back to GitHub Pages. It does not load analytics or external scripts.
The Supabase `verify-payment` function verifies the transaction with Paystack
and records the outcome through the payment ledger before confirmation.
Paystack webhook signatures are checked by the separate Supabase webhook, not
by this callback.

The existing flow allows retry with the same valid cookie until expiry; it is
not a one-use token. The ledger handles repeated verification idempotently.
The initial callback URL contains a payment reference. Before use, verify that
Vercel, CDN, monitoring and error-reporting logs do not retain or expose query
strings; application response headers cannot protect the initial request.

## Local and isolated test-mode checks

From the repository root, run:

```sh
node --test tests/vercel-payment-service.test.mjs
npm test --prefix supabase/tests/event-payments
```

Only after explicit approval, use a separate staging Supabase project and
Paystack **test-mode** credentials with a test-mode Vercel environment. Use
test data, never real customers or refunds. Verify registration, the exact
callback URL, Paystack verification and a signed test webhook; test failed and
pending payments, concurrent flows, expiry, retry, CORS rejection and ledger
idempotency. Confirm the GitHub Pages link and email behavior. These local
mocked tests do not establish that Paystack, Vercel or Supabase integration is
operational.
