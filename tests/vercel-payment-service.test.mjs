import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';

const root = new URL('../', import.meta.url);
const service = new URL('vercel-payment-service/', root);
const require = createRequire(import.meta.url);
const callback = require('../vercel-payment-service/api/payment-callback.js');
const verify = require('../vercel-payment-service/api/payment-return.js');
const origin = 'https://return.example.test';
const database = 'https://database.example.test';
const reference = `PH-${randomUUID()}`;

function response() {
  return {
    headers: {},
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    end(value = '') { this.body = value; },
  };
}

function fixture(t) {
  const values = {
    PAYMENT_CALLBACK_ORIGIN: origin,
    SUPABASE_URL: database,
    SUPABASE_SERVICE_ROLE_KEY: 'test-service-key',
    PUBLIC_API_KEY: 'test-public-key',
  };
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const sessions = new Map();
  const calls = [];
  const state = { now: 0, status: 200, result: { confirmed: true, email_sent: true } };
  t.mock.method(globalThis, 'fetch', async (target, options) => {
    calls.push(target);
    const body = JSON.parse(options.body);
    if (target.endsWith('/begin_event_payment_return')) {
      assert.equal(options.headers.apikey, values.SUPABASE_SERVICE_ROLE_KEY);
      if (body.p_reference !== reference) return Response.json(false);
      sessions.set(body.p_flow_id, { hash: body.p_token_hash, expires: state.now + 900 });
      return Response.json(true);
    }
    if (target.endsWith('/read_event_payment_return')) {
      assert.equal(options.headers.apikey, values.SUPABASE_SERVICE_ROLE_KEY);
      const session = sessions.get(body.p_flow_id);
      return Response.json(session && session.hash === body.p_token_hash && session.expires > state.now
        ? { reference, event_slug: 'example-event' } : null);
    }
    if (target === `${database}/functions/v1/verify-payment`) {
      assert.equal(options.headers.apikey, values.PUBLIC_API_KEY);
      assert.equal(options.headers.Origin, origin);
      assert.equal(body.reference, reference);
      return Response.json(state.result, { status: state.status });
    }
    throw new Error(`Unexpected request: ${target}`);
  });
  async function begin(query = `reference=${reference}`) {
    const res = response();
    await callback({ method: 'GET', url: `/api/payment-callback?${query}` }, res);
    return res;
  }
  async function check(flow, cookie, headers = {}) {
    const res = response();
    await verify({
      method: 'POST', body: { flow },
      headers: { origin, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', cookie, ...headers },
    }, res);
    return res;
  }
  return { begin, check, calls, sessions, state, values };
}

function flowOf(res) { return new URL(res.headers.location, origin).searchParams.get('flow'); }
function cookieOf(res) { return res.headers['set-cookie'].split(';')[0]; }

test('isolated handlers and return script match the tested original implementation', async () => {
  for (const path of ['api/payment-callback.js', 'api/payment-return.js', 'lib/payment-return.js', 'assets/js/payment-return.js']) {
    assert.equal(await readFile(new URL(path, service), 'utf8'), await readFile(new URL(path, root), 'utf8'), path);
  }
});

test('callback creates independent secure flows and removes the payment reference', async t => {
  const f = fixture(t);
  const first = await f.begin();
  const second = await f.begin(`trxref=${reference}&other=private`);
  assert.equal(first.statusCode, 303);
  assert.match(first.headers['set-cookie'], /^__Host-ph_payment_[a-f0-9]{32}=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=900; Secure; HttpOnly; SameSite=Lax$/);
  assert.notEqual(flowOf(first), flowOf(second));
  assert.doesNotMatch(first.headers.location + first.headers['set-cookie'], new RegExp(reference));
  assert.doesNotMatch(second.headers.location, /other|private/);
  assert.equal(first.headers['referrer-policy'], 'no-referrer');
  assert.equal(first.headers['cache-control'], 'no-store');
  const token = cookieOf(first).split('=')[1];
  assert.equal(f.sessions.get(flowOf(first)).hash, createHash('sha256').update(token).digest('hex'));
  assert.equal((await f.begin('reference=invalid')).headers.location, '/payment-return.html?error=missing');
  assert.equal((await f.begin(`reference=${reference}&trxref=PH-conflict`)).headers.location, '/payment-return.html?error=missing');
});

test('missing or invalid configuration fails before creating a session', async t => {
  const f = fixture(t);
  for (const [key, value] of [
    ['PAYMENT_CALLBACK_ORIGIN', ''],
    ['PAYMENT_CALLBACK_ORIGIN', 'http://return.example.test'],
    ['PAYMENT_CALLBACK_ORIGIN', 'https://return.example.test/path'],
    ['PAYMENT_CALLBACK_ORIGIN', 'https://naby-s.github.io'],
    ['SUPABASE_URL', 'https://database.example.test/path'],
    ['SUPABASE_SERVICE_ROLE_KEY', ''],
    ['PUBLIC_API_KEY', ''],
  ]) {
    process.env[key] = value;
    const result = await f.begin();
    assert.equal(result.headers.location, '/payment-return.html?error=unavailable', key);
    assert.equal(result.headers['set-cookie'], undefined);
    assert.equal(f.calls.length, 0);
    process.env[key] = f.values[key];
  }
  delete process.env.PUBLIC_API_KEY;
  assert.equal((await f.check('a'.repeat(32), 'irrelevant')).statusCode, 503);
  assert.equal(f.calls.length, 0);
});

test('verification rejects unauthorized origins, invalid cookies and expired flows', async t => {
  const f = fixture(t);
  const first = await f.begin();
  const second = await f.begin();
  const flow = flowOf(first);
  const cookie = cookieOf(first);
  const before = f.calls.length;
  assert.equal((await f.check(flow, cookie, { origin: 'https://attacker.example' })).statusCode, 403);
  assert.equal((await f.check(flow, cookie, { 'sec-fetch-site': 'cross-site' })).statusCode, 403);
  assert.equal((await f.check(flow, cookie, { 'content-type': 'text/plain' })).statusCode, 403);
  assert.equal(f.calls.length, before);
  assert.equal((await f.check(flow, cookieOf(second))).statusCode, 410);
  assert.equal((await f.check(flow, `${cookie}; ${cookie}`)).statusCode, 410);
  assert.equal((await f.check('invalid', cookie)).statusCode, 400);
  f.state.now = 900;
  assert.equal((await f.check(flow, cookie)).statusCode, 410);
  assert.equal(f.calls.filter(call => call.endsWith('/functions/v1/verify-payment')).length, 0);
});

test('only explicit ledger-backed confirmation succeeds, and retry retains the flow', async t => {
  const f = fixture(t);
  const first = await f.begin();
  const flow = flowOf(first);
  const cookie = cookieOf(first);
  f.state.status = 503;
  assert.equal((await f.check(flow, cookie)).statusCode, 503);
  f.state.status = 200;
  f.state.result = {};
  assert.equal((await f.check(flow, cookie)).statusCode, 503);
  f.state.result = { confirmed: false };
  assert.equal((await f.check(flow, cookie)).statusCode, 503);
  f.state.status = 409;
  assert.equal((await f.check(flow, cookie)).statusCode, 409);
  f.state.status = 200;
  f.state.result = { confirmed: true, email_sent: true };
  const [success, retry] = await Promise.all([f.check(flow, cookie), f.check(flow, cookie)]);
  assert.equal(success.statusCode, 200);
  assert.equal(JSON.parse(success.body).confirmed, true);
  assert.equal(retry.statusCode, 200);
  assert.equal(success.headers['set-cookie'], undefined);
  assert.doesNotMatch(success.body, new RegExp(reference));
});

test('routes and isolated page keep callback handling and same-origin verification', async () => {
  const config = JSON.parse(await readFile(new URL('vercel.json', service), 'utf8'));
  const page = await readFile(new URL('payment-return.html', service), 'utf8');
  const script = await readFile(new URL('assets/js/payment-return.js', service), 'utf8');
  const callbackRoutes = config.routes.filter(route => route.dest === '/api/payment-callback');
  assert.deepEqual(callbackRoutes.map(route => route.has[0].key), ['payment', 'reference', 'trxref', 'transaction_id']);
  assert.ok(callbackRoutes.every(route => new RegExp(`^${route.src}$`).test('/event.html')));
  const route = config.routes.find(item => item.src === '/payment-return\\.html');
  assert.equal(route.continue, true);
  assert.equal(route.headers['Referrer-Policy'], 'no-referrer');
  assert.match(route.headers['Content-Security-Policy'], /connect-src 'self'/);
  assert.doesNotMatch(page, /googletagmanager|google-analytics|<(?:script|link)\b[^>]+(?:src|href)=["']https?:\/\//i);
  assert.match(page, /src="assets\/js\/payment-return\.js"/);
  const elements = {
    'payment-return-message': { textContent: '' },
    'payment-return-retry': { hidden: true, addEventListener(_type, fn) { this.click = fn; } },
    'payment-return-event': {},
  };
  let result = { confirmed: false };
  let request;
  vm.runInNewContext(script, {
    URLSearchParams, location: { search: `?flow=${'a'.repeat(32)}` },
    document: { getElementById: id => elements[id] },
    fetch: async (url, options) => {
      request = { url, options };
      return { ok: true, status: 200, json: async () => result };
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(request.url, '/api/payment-return');
  assert.equal(request.options.credentials, 'same-origin');
  assert.doesNotMatch(elements['payment-return-message'].textContent, /Payment confirmed/);
  result = { confirmed: true, event_slug: 'example-event' };
  elements['payment-return-retry'].click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(elements['payment-return-message'].textContent, /Payment confirmed/);
  assert.equal(elements['payment-return-event'].href, 'https://naby-s.github.io/psalmshouse-website/event.html?e=example-event');
});
