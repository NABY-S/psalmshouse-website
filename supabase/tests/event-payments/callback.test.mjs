import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const root = new URL('../../../', import.meta.url);
const html = await readFile(new URL('event.html', root), 'utf8');
const gtm = await readFile(new URL('assets/js/gtm.js', root), 'utf8');
const callback = html.match(/<script>\s*(\(function \(\) \{[\s\S]*?\}\(\)\);)\s*<\/script>/)?.[1];
assert.ok(callback, 'callback bootstrap must exist in the actual event page');

function loadPage(query, { response = { confirmed: true, email_sent: true }, failHistory = false, historyState = null } = {}) {
  let url = new URL(`https://example.test/event.html${query}`);
  const listeners = {};
  const scripts = [];
  const requests = [];
  const window = {
    PH_CONFIG: { SUPABASE_URL: 'https://db.example.test', SUPABASE_ANON_KEY: 'public-key' },
    addEventListener(name, fn) { listeners[name] = fn; },
    location: { reload() {} },
  };
  const context = vm.createContext({
    window, URL, Promise, Error,
    get location() { return url; },
    history: {
      state: historyState,
      replaceState(state, _title, path) {
        if (failHistory) throw new Error('history unavailable');
        this.state = state;
        url = new URL(path, url);
      },
    },
    fetch(requestUrl, options) {
      requests.push({ url: requestUrl, options, pageUrl: url.href });
      return Promise.resolve({
        ok: !response?.error,
        json: () => Promise.resolve(response),
      });
    },
    document: {
      createElement: () => ({}),
      head: { appendChild: script => scripts.push(script) },
    },
  });
  vm.runInContext(callback, context);
  vm.runInContext(gtm, context);
  return {
    window, scripts, requests,
    get url() { return url; },
    consent(analytics) { listeners['ph:cookie-consent-changed']?.({ detail: { analytics } }); },
  };
}

test('callback bootstrap runs before GTM and sets no-referrer before resources', () => {
  assert.ok(html.indexOf('name="referrer" content="no-referrer"') < html.indexOf('src="assets/js/config.js"'));
  assert.ok(html.indexOf(callback) < html.indexOf('src="assets/js/gtm.js'));
});

test('consented callbacks clean identifiers before verification and never start GTM', async () => {
  const page = loadPage('?e=event&payment=verify&reference=PH-test&trxref=PH-test&transaction_id=123&other=private#details');
  page.consent(true);
  assert.equal(page.url.href, 'https://example.test/event.html');
  assert.equal(page.window.PH_EVENT_SLUG, 'event');
  assert.equal(page.requests.length, 1);
  assert.equal(page.requests[0].pageUrl, page.url.href);
  assert.deepEqual(JSON.parse(page.requests[0].options.body), { reference: 'PH-test' });
  assert.equal(page.scripts.length, 0);
  assert.equal(page.window.dataLayer, undefined);
  assert.equal((await page.window.PH_PAYMENT_RESULT).result.confirmed, true);
});

test('failed or missing references remain clean and do not load analytics', async () => {
  const failed = loadPage('?e=event&payment=verify&trxref=PH-test', { response: { error: 'Payment failed' } });
  failed.consent(true);
  assert.equal(failed.url.search, '');
  assert.equal((await failed.window.PH_PAYMENT_RESULT).error.message, 'Payment failed');
  assert.equal(failed.scripts.length, 0);

  const missing = loadPage('?e=event&payment=verify');
  missing.consent(true);
  assert.equal(missing.url.search, '');
  assert.equal((await missing.window.PH_PAYMENT_RESULT).missing, true);
  assert.equal(missing.requests.length, 0);
  assert.equal(missing.scripts.length, 0);
});

test('a successful HTTP response without explicit confirmation does not confirm payment', async () => {
  for (const response of [{ confirmed: false }, {}, null]) {
    const page = loadPage('?e=event&payment=verify&reference=PH-test', { response });
    page.consent(true);
    assert.equal((await page.window.PH_PAYMENT_RESULT).error.message, 'Payment could not be confirmed.');
    assert.equal(page.scripts.length, 0);
  }
});

test('history failure blocks analytics and reports an error without verifying', async () => {
  const page = loadPage('?e=event&payment=verify&reference=PH-test', { failHistory: true });
  page.consent(true);
  assert.match((await page.window.PH_PAYMENT_RESULT).error.message, /securely process/);
  assert.equal(page.requests.length, 0);
  assert.equal(page.scripts.length, 0);
});

test('ordinary event pages retain consent-gated, single-load GTM behavior', () => {
  const page = loadPage('?e=event');
  page.consent(false);
  assert.equal(page.scripts.length, 0);
  page.consent(true);
  page.consent(true);
  assert.equal(page.scripts.length, 1);
  assert.match(page.scripts[0].src, /GTM-PNXQ465H/);
});

test('refreshing a scrubbed fallback retains the event and does not load GTM', async () => {
  const page = loadPage('', { historyState: { phPaymentReturn: true, phEventSlug: 'event' } });
  page.consent(true);
  assert.equal(page.scripts.length, 0);
  assert.equal(page.window.PH_EVENT_SLUG, 'event');
  assert.match((await page.window.PH_PAYMENT_RESULT).error.message, /interrupted/);
});
