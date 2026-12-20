import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const secret = randomUUID();
const publicKey = randomUUID();
const serviceKey = randomUUID();
const origin = 'https://website.example.test';
const url = 'https://database.example.test';
const reference = `PH-${randomUUID()}`;
const eventId = randomUUID();
const registrationId = randomUUID();
const values = {
  SUPABASE_URL: url,
  SUPABASE_SERVICE_ROLE_KEY: serviceKey,
  PUBLIC_API_KEY: publicKey,
  ALLOWED_ORIGIN: origin,
  PAYSTACK_SECRET_KEY: secret,
};
const handlers = [];
globalThis.Deno = { env: { get: (name) => values[name] }, serve: (handler) => handlers.push(handler) };
await import('../../functions/verify-payment/index.ts');
await import('../../functions/register-event/index.ts');
await import('../../functions/paystack-webhook/index.ts');
const [verify, register, webhook] = handlers;
const originalFetch = globalThis.fetch;
const calls = [];
let mode = 'verified';

function response(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

globalThis.fetch = async (target, options = {}) => {
  const address = String(target);
  calls.push({ address, options });
  if (address.startsWith('https://api.paystack.co/transaction/verify/')) {
    return response({ status: true, data: {
      status: mode === 'pending' ? 'pending' : 'success', reference, id: 123, amount: mode === 'mismatch' ? 1 : 5000,
      currency: 'GHS', domain: 'test', customer: { email: 'buyer@example.test' },
    } });
  }
  if (address === 'https://api.paystack.co/transaction/initialize') {
    if (mode === 'paid-success') {
      return response({ status: true, data: { authorization_url: 'https://checkout.example.test/start' } });
    }
    return response({ status: false }, 400);
  }
  if (address.startsWith(`${url}/rest/v1/registrations?`)) {
    return response([{
      id: registrationId, event_id: eventId, participant_name: 'Buyer', email: 'buyer@example.test',
      payment_amount: 5000, payment_currency: 'GHS', payment_status: 'pending',
      registration_status: 'pending', confirmation_sent_at: '2026-01-01T00:00:00Z',
    }]);
  }
  if (address.startsWith(`${url}/rest/v1/events?`)) {
    return response([{
      id: eventId, title: 'Event', slug: 'event', is_paid: mode !== 'free', registration_fee: 50, currency: 'GHS',
    }]);
  }
  if (address === `${url}/rest/v1/rpc/record_verified_event_payment`) {
    return response(mode === 'review'
      ? { confirmed: false, status: 'review_required' }
      : { confirmed: true, status: 'successful' });
  }
  if (address === `${url}/rest/v1/rpc/check_event_registration_rate_limit`) return response(true);
  if (address === `${url}/rest/v1/rpc/create_event_registration`) {
    return response({ registration_id: registrationId, amount_subunits: 5000, currency: 'GHS' });
  }
  if (address === `${url}/rest/v1/rpc/record_event_payment_initialization_failure`) return response(null);
  throw new Error(`Unexpected outbound request: ${address}`);
};

function request(path, body) {
  return new Request(`${url}/functions/v1/${path}`, {
    method: 'POST',
    headers: { origin, apikey: publicKey, 'content-type': 'application/json', 'x-real-ip': '127.0.0.1' },
    body: JSON.stringify(body),
  });
}

test('verification records matching provider data before confirmation', async () => {
  calls.length = 0;
  mode = 'verified';
  const result = await verify(request('verify-payment', { reference }));
  assert.equal(result.status, 200);
  assert.equal((await result.json()).confirmed, true);
  const ledger = calls.find((call) => call.address.endsWith('/rpc/record_verified_event_payment'));
  assert.ok(ledger);
  assert.equal(JSON.parse(ledger.options.body).p_transaction_id, '123');
  assert.equal(calls.some((call) => call.options.method === 'PATCH'), false);

  calls.length = 0;
  mode = 'mismatch';
  assert.equal((await verify(request('verify-payment', { reference }))).status, 400);
  assert.equal(calls.some((call) => call.address.endsWith('/rpc/record_verified_event_payment')), false);
  calls.length = 0;
  mode = 'pending';
  assert.equal((await verify(request('verify-payment', { reference }))).status, 400);
  assert.equal(calls.some((call) => call.address.endsWith('/rpc/record_verified_event_payment')), false);
});

test('paid registration initializes a checkout with the event callback', async () => {
  calls.length = 0;
  mode = 'paid-success';
  const result = await register(request('register-event', {
    event_id: eventId, name: 'Buyer', email: 'buyer@example.test', phone: '123',
  }));
  assert.equal(result.status, 200);
  assert.equal((await result.json()).authorization_url, 'https://checkout.example.test/start');
  const initialize = calls.find((call) => call.address === 'https://api.paystack.co/transaction/initialize');
  const callback = new URL(JSON.parse(initialize.options.body).callback_url);
  assert.equal(callback.origin, origin);
  assert.equal(callback.pathname, '/event.html');
  assert.equal(callback.searchParams.get('payment'), 'verify');
  assert.equal(callback.searchParams.get('e'), 'event');
});

test('review-required payment is not presented as confirmed', async () => {
  mode = 'review';
  const result = await verify(request('verify-payment', { reference }));
  assert.equal(result.status, 409);
  assert.match((await result.json()).error, /needs review/);
});

test('existing registration records failed initialization through the ledger RPC', async () => {
  calls.length = 0;
  mode = 'paid';
  const result = await register(request('register-event', {
    event_id: eventId, name: 'Buyer', email: 'buyer@example.test', phone: '123',
  }));
  assert.equal(result.status, 502);
  assert.ok(calls.some((call) => call.address.endsWith('/rpc/record_event_payment_initialization_failure')));
  assert.equal(calls.some((call) => call.options.method === 'PATCH'), false);
});

test('free registration remains free if confirmation email is not configured', async () => {
  calls.length = 0;
  mode = 'free';
  const result = await register(request('register-event', {
    event_id: eventId, name: 'Buyer', email: 'buyer@example.test', phone: '123',
  }));
  assert.equal(result.status, 200);
  assert.equal((await result.json()).registered, true);
  assert.equal(calls.some((call) => call.address.includes('api.paystack.co')), false);
});

test('signed webhook uses the same verification path', async () => {
  mode = 'review';
  calls.length = 0;
  const body = JSON.stringify({ event: 'charge.success', data: { reference } });
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-512' }, false, ['sign']);
  const digest = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)));
  const signature = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  const valid = new Request(`${url}/functions/v1/paystack-webhook`, {
    method: 'POST', headers: { 'x-paystack-signature': signature }, body,
  });
  assert.equal((await webhook(valid)).status, 200);
  assert.ok(calls.some((call) => call.address.endsWith('/rpc/record_verified_event_payment')));
  calls.length = 0;
  const invalid = new Request(`${url}/functions/v1/paystack-webhook`, {
    method: 'POST', headers: { 'x-paystack-signature': 'invalid' }, body,
  });
  assert.equal((await webhook(invalid)).status, 401);
  assert.equal(calls.length, 0);
});

process.on('exit', () => { globalThis.fetch = originalFetch; });
