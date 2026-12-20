import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';

const origin = 'https://website.example.test';
const url = 'https://database.example.test';
const secret = `sk_test_${randomUUID()}`;
const serviceKey = randomUUID();
const publicKey = randomUUID();
const admin = randomUUID();
const manager = randomUUID();
const inactive = randomUUID();
const event = randomUUID();
const transactionReference = `PH-${randomUUID()}`;
const values = {
  SUPABASE_URL: url,
  SUPABASE_SERVICE_ROLE_KEY: serviceKey,
  PUBLIC_API_KEY: publicKey,
  ALLOWED_ORIGIN: origin,
  PAYSTACK_SECRET_KEY: secret,
};
const handlers = [];
globalThis.Deno = { env: { get: (name) => values[name] }, serve: (handler) => handlers.push(handler) };
await import('../../functions/refund-event/index.ts');
await import('../../functions/paystack-webhook/index.ts');
const [refundHandler, webhook] = handlers;

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
});
const root = new URL('../../', import.meta.url);
const sql = async (path) => readFile(new URL(path, root), 'utf8');

async function setup() {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon NOLOGIN;
    CREATE ROLE authenticated NOLOGIN;
    CREATE ROLE service_role NOLOGIN BYPASSRLS;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users (id uuid PRIMARY KEY, email text, raw_user_meta_data jsonb);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
      AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
    CREATE SCHEMA storage;
    CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean);
    CREATE TABLE storage.objects (id uuid DEFAULT gen_random_uuid(), bucket_id text);
  `);
  await db.exec((await sql('schema.sql')).replace('create extension if not exists pgcrypto;', ''));
  await db.exec(`
    ALTER TABLE auth.users DISABLE TRIGGER on_auth_user_created;
    INSERT INTO auth.users (id, email) VALUES
      ('${admin}', 'super@example.test'), ('${manager}', 'manager@example.test'),
      ('${inactive}', 'inactive@example.test');
    ALTER TABLE auth.users ENABLE TRIGGER on_auth_user_created;
    INSERT INTO public.users (authentication_id, email, role, active) VALUES
      ('${admin}', 'super@example.test', 'super_admin', true),
      ('${manager}', 'manager@example.test', 'event_admin', true),
      ('${inactive}', 'inactive@example.test', 'super_admin', false);
    INSERT INTO public.events (id, title, slug, start_datetime, end_datetime, is_paid, registration_fee, max_participants, status)
    VALUES ('${event}', 'Paid event', 'refund-event-test', now(), now() + interval '1 day', true, 50, 20, 'published');
  `);
  for (const name of [
    '20261219233000_event_payment_foundations.sql',
    '20261219233100_event_payment_reservations.sql',
    '20261219233200_event_payment_refunds.sql',
    '20261219233300_event_payment_verification.sql',
  ]) await db.exec(await sql(`migrations/${name}`));
  const registration = (await db.query(
    'SELECT public.reserve_event_registration($1,$2,$3,$4,$5::jsonb,$6,$7,$8) AS result',
    [event, 'Buyer', 'buyer@example.test', '123',
      JSON.stringify([{ name: 'Buyer', email: 'buyer@example.test' }]), transactionReference, 'test', randomUUID()],
  )).rows[0].result;
  await db.query('SELECT public.record_verified_event_payment($1,$2,$3,$4,$5,$6)', [
    transactionReference, '123456', 5000, 'GHS', 'buyer@example.test', 'test',
  ]);
  const paymentId = (await db.query(
    'SELECT id FROM public.event_payments WHERE registration_id = $1', [registration.registration_id],
  )).rows[0].id;
  await db.query(`
    INSERT INTO public.event_tickets (registration_id, payment_id, attendee_id)
    SELECT registration_id, $2, id FROM public.event_attendees WHERE registration_id = $1
      AND NOT EXISTS (SELECT 1 FROM public.event_tickets WHERE attendee_id = event_attendees.id)
  `, [registration.registration_id, paymentId]);
  return { db, registrationId: registration.registration_id, paymentId };
}

function request(body, token = admin) {
  return new Request(`${url}/functions/v1/refund-event`, {
    method: 'POST',
    headers: { origin, apikey: publicKey, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function signedWebhook(data) {
  const body = JSON.stringify({ event: 'refund.processed', data });
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-512' }, false, ['sign']);
  const digest = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)));
  const signature = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return new Request(`${url}/functions/v1/paystack-webhook`, {
    method: 'POST', headers: { 'x-paystack-signature': signature }, body,
  });
}

test('refund endpoint and signed webhook use the existing ledger safely', async (t) => {
  const { db, registrationId, paymentId } = await setup();
  const originalFetch = globalThis.fetch;
  const providerRefunds = new Map();
  const calls = [];
  let submissions = 0;
  let lookupUnavailable = false;
  let hiddenOnce = false;
  let lostResponse = false;
  let override = null;
  let transactionOverride = null;
  let nextStatus = 'pending';
  let providerSequence = 0;
  globalThis.fetch = async (target, options = {}) => {
    const address = new URL(String(target));
    calls.push({ address: address.toString(), method: options.method || 'GET' });
    if (address.origin === url && address.pathname === '/auth/v1/user') {
      const token = new Headers(options.headers).get('authorization')?.replace(/^Bearer /, '');
      return [admin, manager, inactive].includes(token) ? json({ id: token }) : json({}, 401);
    }
    if (address.origin === url && address.pathname.startsWith('/rest/v1/')) {
      const headers = new Headers(options.headers);
      assert.equal(headers.get('apikey'), serviceKey);
      assert.equal(headers.get('authorization'), `Bearer ${serviceKey}`);
      const path = address.pathname.slice('/rest/v1/'.length);
      const param = (name) => address.searchParams.get(name)?.slice(3);
      try {
        if (path === 'users') return json((await db.query(
          "SELECT id FROM public.users WHERE authentication_id = $1 AND active AND role = 'super_admin'", [param('authentication_id')],
        )).rows);
        if (path === 'event_payments') {
          const byId = address.searchParams.has('id');
          return json((await db.query(
            `SELECT id, provider_reference, provider_transaction_id, environment, currency, amount::int FROM public.event_payments WHERE ${byId ? 'id' : 'provider_reference'} = $1`,
            [param(byId ? 'id' : 'provider_reference')],
          )).rows);
        }
        if (path === 'event_refunds') {
          const reference = param('provider_reference');
          return json((await db.query(
            `SELECT payment_id, provider_reference, amount::int, status FROM public.event_refunds WHERE payment_id = $1 AND ${
              reference ? 'provider_reference = $2' : "status IN ('requested','pending','processing','needs_attention')"
            }`, reference ? [param('payment_id'), reference] : [param('payment_id')],
          )).rows);
        }
        const body = JSON.parse(options.body);
        if (path === 'rpc/request_event_refund') return json((await db.query(
          'SELECT public.request_event_refund($1,$2,$3,$4,$5) AS result',
          [body.p_payment_id, body.p_amount, body.p_reason, body.p_reference, body.p_actor_auth_id],
        )).rows[0].result);
        if (path === 'rpc/record_event_refund_status') return json((await db.query(
          'SELECT public.record_event_refund_status($1,$2,$3,$4,$5,$6,$7) AS result',
          [body.p_reference, body.p_provider_refund_id, body.p_amount, body.p_currency, body.p_transaction_reference, body.p_status, body.p_source],
        )).rows[0].result);
      } catch {
        return json({ message: 'Database request rejected.' }, 400);
      }
      throw new Error(`Unexpected database request: ${path}`);
    }
    if (address.origin === 'https://api.paystack.co' && address.pathname.startsWith('/transaction/verify/')) {
      assert.equal(new Headers(options.headers).get('authorization'), `Bearer ${secret}`);
      return json({ status: true, data: {
        id: 123456, reference: transactionReference, amount: 5000, currency: 'GHS', domain: 'test',
        ...transactionOverride,
      } });
    }
    if (address.origin === 'https://api.paystack.co' && address.pathname === '/refund') {
      assert.equal(new Headers(options.headers).get('authorization'), `Bearer ${secret}`);
      if (options.method === 'POST') {
        submissions++;
        const body = JSON.parse(options.body);
        assert.equal(body.transaction, transactionReference);
        if (providerRefunds.has(body.reference)) return json({ status: false }, 409);
        providerRefunds.set(body.reference, {
          id: ++providerSequence, reference: body.reference, transaction: 123456,
          amount: body.amount, currency: body.currency, domain: 'test', status: nextStatus,
        });
        if (lostResponse) { lostResponse = false; throw new Error('Simulated lost provider response'); }
        return json({ status: true, data: providerRefunds.get(body.reference) });
      }
      if (lookupUnavailable) return json({ status: false }, 503);
      if (hiddenOnce) { hiddenOnce = false; return json({ status: true, data: [] }); }
      const found = providerRefunds.get(address.searchParams.get('reference'));
      return json({ status: true, data: found ? [{ ...found, ...override }] : [] });
    }
    throw new Error(`Unexpected outbound request: ${address}`);
  };
  const payload = (reference, amount) => ({ action: 'request', payment_id: paymentId, reference, amount, reason: 'Customer request' });
  const sync = (reference) => ({ action: 'reconcile', payment_id: paymentId, reference });
  const ticket = async () => (await db.query('SELECT status FROM public.event_tickets WHERE registration_id = $1', [registrationId])).rows[0].status;
  const refundStatus = async (reference) => (await db.query('SELECT status FROM public.event_refunds WHERE provider_reference = $1', [reference])).rows[0]?.status;
  try {
    await t.test('rejects unauthorized and inactive administrators before contacting Paystack', async () => {
      for (const token of ['invalid', manager, inactive]) {
        const result = await refundHandler(request(payload('refund-auth-01', 1000), token));
        assert.equal(result.status, token === 'invalid' ? 401 : 403);
      }
      assert.equal(submissions, 0);
      assert.equal((await db.query('SELECT count(*)::int AS n FROM public.event_refunds')).rows[0].n, 0);
    });

    await t.test('rejects a mismatched provider environment or transaction before submission', async () => {
      values.PAYSTACK_SECRET_KEY = `sk_live_${randomUUID()}`;
      assert.equal((await refundHandler(request(payload('refund-failed-01', 5000)))).status, 503);
      assert.equal((await db.query('SELECT count(*)::int AS n FROM public.event_refunds')).rows[0].n, 0);
      values.PAYSTACK_SECRET_KEY = secret;
      transactionOverride = { id: 999 };
      assert.equal((await refundHandler(request(payload('refund-failed-01', 5000)))).status, 503);
      assert.equal(await refundStatus('refund-failed-01'), 'requested');
      assert.equal(submissions, 0);
      transactionOverride = null;
    });

    await t.test('provider outage is recoverable without changing payment or tickets', async () => {
      lookupUnavailable = true;
      assert.equal((await refundHandler(request(payload('refund-failed-01', 5000)))).status, 503);
      assert.equal(await refundStatus('refund-failed-01'), 'requested');
      assert.equal(await ticket(), 'valid');
      assert.equal(submissions, 0);
      assert.equal((await refundHandler(request(payload('refund-overlap-01', 5000)))).status, 503);
      assert.equal(await refundStatus('refund-overlap-01'), undefined);
      lookupUnavailable = false;
      providerRefunds.set('refund-failed-01', {
        id: ++providerSequence, reference: 'refund-failed-01', transaction: 123456,
        amount: 5000, currency: 'GHS', domain: 'test', status: 'pending',
      });
      hiddenOnce = true;
      assert.equal((await refundHandler(request(sync('refund-failed-01')))).status, 200);
      assert.equal(submissions, 1);
      assert.equal(await refundStatus('refund-failed-01'), 'pending');
      assert.equal(await ticket(), 'valid');
    });

    await t.test("a processed notification cannot override the provider's pending status", async () => {
      const data = { transaction_reference: transactionReference, refund_reference: null, status: 'processed' };
      assert.equal((await webhook(await signedWebhook(data))).status, 200);
      assert.equal(await refundStatus('refund-failed-01'), 'pending');
      assert.equal(await ticket(), 'valid');
    });

    await t.test('mismatched provider details never update the ledger', async () => {
      for (const change of [
        { amount: 1 }, { currency: 'USD' }, { domain: 'live' }, { transaction: 999 },
        { reference: 'other-refund' }, { id: null }, { status: 'success' },
      ]) {
        override = change;
        assert.equal((await refundHandler(request(sync('refund-failed-01')))).status, 503);
        assert.equal(await refundStatus('refund-failed-01'), 'pending');
        assert.equal(await ticket(), 'valid');
      }
      override = null;
    });

    await t.test('a verified failed refund leaves the ticket and payment unchanged', async () => {
      providerRefunds.get('refund-failed-01').status = 'needs-attention';
      assert.equal((await refundHandler(request(sync('refund-failed-01')))).status, 200);
      assert.equal(await refundStatus('refund-failed-01'), 'needs_attention');
      assert.equal(await ticket(), 'valid');
      providerRefunds.get('refund-failed-01').status = 'failed';
      assert.equal((await refundHandler(request(sync('refund-failed-01')))).status, 200);
      assert.equal(await refundStatus('refund-failed-01'), 'failed');
      assert.equal(await ticket(), 'valid');
      assert.equal((await db.query('SELECT status FROM public.event_payments WHERE id = $1', [paymentId])).rows[0].status, 'successful');
    });

    await t.test('processed partial refunds and duplicate requests keep the ticket valid', async () => {
      nextStatus = 'processed';
      const partial = payload('refund-partial-01', 2000);
      const first = await refundHandler(request(partial));
      assert.equal(first.status, 200);
      assert.equal((await first.json()).refund_type, 'partial');
      const count = submissions;
      assert.equal((await refundHandler(request(partial))).status, 200);
      assert.equal(submissions, count);
      assert.equal(await ticket(), 'valid');
      assert.equal((await db.query('SELECT status FROM public.event_payments WHERE id = $1', [paymentId])).rows[0].status, 'partially_refunded');
    });

    await t.test('concurrent retries and a lost response create only one final refund', async () => {
      nextStatus = 'pending';
      lostResponse = true;
      const final = payload('refund-final-01', 3000);
      const before = providerRefunds.size;
      const results = await Promise.all([refundHandler(request(final)), refundHandler(request(final))]);
      assert.deepEqual(results.map((result) => result.status), [200, 200]);
      assert.equal(providerRefunds.size, before + 1);
      assert.equal(await refundStatus(final.reference), 'pending');
      assert.equal(await ticket(), 'valid');
      assert.equal((await db.query('SELECT count(*)::int AS n FROM public.event_refunds WHERE provider_reference = $1', [final.reference])).rows[0].n, 1);
    });

    await t.test('signed notification rechecks the provider before final ticket invalidation', async () => {
      providerRefunds.get('refund-final-01').status = 'processed';
      const data = { transaction_reference: transactionReference, refund_reference: null, status: 'processed' };
      override = { amount: 1 };
      assert.equal((await webhook(await signedWebhook(data))).status, 500);
      assert.equal(await ticket(), 'valid');
      override = null;
      assert.equal((await webhook(await signedWebhook(data))).status, 200);
      assert.equal(await ticket(), 'refunded');
      assert.equal((await db.query('SELECT status FROM public.event_payments WHERE id = $1', [paymentId])).rows[0].status, 'refunded');
      assert.equal((await db.query("SELECT details->>'source' AS source FROM public.event_payment_audit WHERE action = 'refund_status_changed' ORDER BY created_at DESC LIMIT 1")).rows[0].source, 'webhook');
      assert.equal((await db.query("SELECT count(*)::int AS n FROM public.event_payment_audit WHERE action = 'refund_requested' AND actor_auth_id = $1", [admin])).rows[0].n, 3);
    });
  } finally {
    globalThis.fetch = originalFetch;
    await db.close();
  }
});
