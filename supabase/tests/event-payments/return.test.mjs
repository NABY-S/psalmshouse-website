import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const callback = require('../../../api/payment-callback.js');
const verify = require('../../../api/payment-return.js');
const origin = 'https://website.example.test';
const database = 'https://database.example.test';
const reference = `PH-${randomUUID()}`;
Object.assign(process.env, {
  PAYMENT_CALLBACK_ORIGIN: origin,
  SUPABASE_URL: database,
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-key',
  PUBLIC_API_KEY: 'test-public-key',
});

const sessions = new Map();
let provider = { confirmed: true, email_sent: true };
let providerStatus = 200;
let calls = 0;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (target, options) => {
  const data = JSON.parse(options.body);
  if (target.endsWith('/begin_event_payment_return')) {
    if (data.p_reference !== reference) return Response.json(false);
    sessions.set(data.p_flow_id, { hash: data.p_token_hash, reference });
    return Response.json(true);
  }
  if (target.endsWith('/read_event_payment_return')) {
    const stored = sessions.get(data.p_flow_id);
    return Response.json(stored && stored.hash === data.p_token_hash
      ? { reference: stored.reference, event_slug: 'example-event' } : null);
  }
  if (target.endsWith('/functions/v1/verify-payment')) {
    assert.equal(data.reference, reference);
    assert.equal(options.headers.Origin, origin);
    calls++;
    return Response.json(provider, { status: providerStatus });
  }
  throw new Error('Unexpected request.');
};

function response() {
  return {
    headers: {},
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    end(value = '') { this.body = value; },
  };
}

async function begin(query = `reference=${reference}`) {
  const res = response();
  await callback({ method: 'GET', url: `/event.html?e=example&${query}&other=private` }, res);
  return res;
}

function flowOf(res) { return new URL(res.headers.location, origin).searchParams.get('flow'); }
function cookieOf(res) { return res.headers['set-cookie'].split(';')[0]; }
async function check(flow, cookie, headers = {}) {
  const res = response();
  await verify({
    method: 'POST', body: { flow },
    headers: { origin, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', cookie, ...headers },
  }, res);
  return res;
}

test('callback creates independent secure sessions without returning the payment reference', async () => {
  const first = await begin();
  const second = await begin(`trxref=${reference}`);
  assert.equal(first.statusCode, 303);
  assert.match(first.headers['set-cookie'], /^__Host-ph_payment_[a-f0-9]{32}=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=900; Secure; HttpOnly; SameSite=Lax$/);
  assert.notEqual(flowOf(first), flowOf(second));
  assert.doesNotMatch(first.headers.location + first.headers['set-cookie'], new RegExp(reference));
  assert.doesNotMatch(first.headers.location, /other|private|example/);
  assert.equal(first.headers['referrer-policy'], 'no-referrer');
  assert.equal(first.headers['cache-control'], 'no-store');
  assert.equal((await begin('payment=verify')).headers.location, '/payment-return.html?error=missing');
  assert.equal((await begin(`reference=${reference}&trxref=PH-conflict`)).headers.location, '/payment-return.html?error=missing');
});

test('callback rejects missing, non-HTTPS, path-bearing and static-host origins', async () => {
  for (const candidate of ['', 'http://return.example.test', 'https://return.example.test/path',
    'https://return.example.test/?q=1', 'https://naby-s.github.io']) {
    process.env.PAYMENT_CALLBACK_ORIGIN = candidate;
    const count = sessions.size;
    const res = await begin();
    assert.equal(res.headers.location, '/payment-return.html?error=unavailable');
    assert.equal(res.headers['set-cookie'], undefined);
    assert.equal(sessions.size, count);
  }
  process.env.PAYMENT_CALLBACK_ORIGIN = origin;
});

test('verification binds each flow to its cookie and rejects cross-origin requests', async () => {
  const first = await begin();
  const second = await begin();
  const firstFlow = flowOf(first);
  const secondFlow = flowOf(second);
  const cookies = `${cookieOf(first)}; ${cookieOf(second)}`;
  assert.equal((await check(firstFlow, cookies)).statusCode, 200);
  assert.equal((await check(secondFlow, cookies)).statusCode, 200);
  assert.equal((await check(firstFlow, cookieOf(second))).statusCode, 410);
  assert.equal((await check(firstFlow, cookieOf(first).replace(/=[^;]+$/, `=${'x'.repeat(43)}`))).statusCode, 410);
  assert.equal((await check('0'.repeat(32), cookieOf(first))).statusCode, 410);
  assert.equal((await check(firstFlow, cookieOf(first), { origin: 'https://attacker.example' })).statusCode, 403);
  assert.equal((await check(firstFlow, cookieOf(first), { 'sec-fetch-site': 'cross-site' })).statusCode, 403);
  assert.equal((await check(firstFlow, `${cookieOf(first)}; ${cookieOf(first)}`)).statusCode, 410);
  sessions.delete(firstFlow);
  assert.equal((await check(firstFlow, cookies)).statusCode, 410);
});

test('failed and interrupted verification can retry without rotating the cookie', async () => {
  const initial = await begin();
  const flow = flowOf(initial);
  const cookie = cookieOf(initial);
  const secret = cookie.split('=')[1];
  assert.equal(sessions.get(flow).hash, createHash('sha256').update(secret).digest('hex'));
  providerStatus = 503;
  assert.equal((await check(flow, cookie)).statusCode, 503);
  providerStatus = 200;
  provider = {};
  assert.equal((await check(flow, cookie)).statusCode, 503);
  provider = { confirmed: false };
  assert.equal((await check(flow, cookie)).statusCode, 503);
  providerStatus = 409;
  assert.equal((await check(flow, cookie)).statusCode, 409);
  providerStatus = 200;
  provider = { confirmed: true, email_sent: true };
  const before = calls;
  const [first, repeated] = await Promise.all([check(flow, cookie), check(flow, cookie)]);
  assert.equal(calls, before + 2);
  assert.equal(JSON.parse(first.body).confirmed, true);
  assert.equal(JSON.parse(repeated.body).confirmed, true);
  assert.equal(first.headers['set-cookie'], undefined);
  assert.doesNotMatch(first.body, new RegExp(reference));
});

test('return page has no analytics and only reports explicit successful confirmation', async () => {
  const root = new URL('../../../', import.meta.url);
  const page = await readFile(new URL('payment-return.html', root), 'utf8');
  const script = await readFile(new URL('assets/js/payment-return.js', root), 'utf8');
  const config = JSON.parse(await readFile(new URL('vercel.json', root), 'utf8'));
  assert.doesNotMatch(page, /googletagmanager|google-analytics|assets\/js\/gtm\.js|<(?:script|link)\b[^>]+(?:src|href)=["']https?:\/\//i);
  const callbackRoutes = config.routes.filter(route => route.dest === '/api/payment-callback');
  assert.deepEqual(callbackRoutes.map(route => route.has[0].key), ['payment', 'reference', 'trxref', 'transaction_id']);
  assert.ok(callbackRoutes.every(route => new RegExp(`^${route.src}$`).test('/event.html')));
  assert.equal(callbackRoutes[0].has[0].value, 'verify');
  assert.ok(config.routes.some(route => route.src === '/book-consultation' && route.dest === '/book-consultation.html'));
  assert.ok(config.routes.some(route => route.src === '/payment-return\\.html' &&
    route.continue === true && route.headers['Referrer-Policy'] === 'no-referrer'));
  assert.equal(config.rewrites, undefined);
  assert.equal(config.headers, undefined);
  const elements = {
    'payment-return-message': { textContent: '' },
    'payment-return-retry': { hidden: true, addEventListener(_type, fn) { this.click = fn; } },
    'payment-return-event': {},
  };
  let reply = { confirmed: false }, target;
  const context = vm.createContext({
    URLSearchParams, location: { search: `?flow=${'a'.repeat(32)}` },
    document: { getElementById: id => elements[id] },
    fetch: async (url) => { target = url; return { ok: true, status: 200, json: async () => reply }; },
  });
  vm.runInContext(script, context);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(target, '/api/payment-return');
  assert.doesNotMatch(elements['payment-return-message'].textContent, /Payment confirmed/);
  assert.equal(elements['payment-return-retry'].hidden, false);
  reply = { confirmed: true, event_slug: 'example-event' };
  elements['payment-return-retry'].click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(elements['payment-return-message'].textContent, /Payment confirmed/);
  assert.equal(elements['payment-return-event'].href, 'https://naby-s.github.io/psalmshouse-website/event.html?e=example-event');
});

process.on('exit', () => { globalThis.fetch = originalFetch; });
