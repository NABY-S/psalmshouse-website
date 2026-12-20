import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../../../admin/admin.js', import.meta.url), 'utf8');
const start = source.indexOf('  /* ================= start ================= */');
assert.notEqual(start, -1);
const instrumented = source.slice(0, start) + `
  window.refundTest = {
    API: API, routes: routes,
    setUser: function (user) { me = user; },
    setHooks: function () {
      confirmBox = async function () { return true; };
      route_ = function () {};
      toast = function () {};
    }
  };
})();`;

function harness(role = 'super_admin') {
  const saved = new Map();
  const storage = {
    getItem: key => saved.get(key) || null,
    setItem: (key, value) => saved.set(key, value),
    removeItem: key => saved.delete(key),
  };
  const window = {
    PH_CONFIG: { SUPABASE_URL: 'https://database.example.test', SUPABASE_ANON_KEY: 'public' },
    crypto: { randomUUID: () => '11111111-1111-4111-8111-111111111111' },
    addEventListener() {},
  };
  runInNewContext(instrumented, { window, sessionStorage: storage, document: {}, URL, Intl, console });
  const app = window.refundTest;
  app.setUser({ id: 'admin-1', role });
  app.setHooks();
  app.API.regs = async () => [{
    id: 'registration-1', event_id: 'event-1', participant_name: 'Buyer',
    email: 'buyer@example.test', registration_status: 'confirmed', payment_status: 'paid',
  }];
  app.API.events = async () => [{ id: 'event-1', title: 'Paid event' }];
  app.API.payments = async () => [{
    id: 'payment-1', registration_id: 'registration-1', amount: 5000,
    currency: 'GHS', status: 'successful', verified_at: '2026-01-01',
  }];
  app.API.refunds = async () => [];
  function view() {
    return {
      innerHTML: '',
      handlers: {},
      addEventListener(type, handler) { this.handlers[type] = handler; },
    };
  }
  return { app, saved, storage, view };
}

test('refund controls are restricted to super administrators', async () => {
  const { app, view } = harness('event_admin');
  app.API.payments = async () => { throw new Error('Managers must not load refund controls'); };
  const page = view();
  await app.routes.registrations(page);
  assert.doesNotMatch(page.innerHTML, /data-refund-form/);
  assert.match(page.innerHTML, /Buyer/);
});

test('admin retry reuses the saved request after an interrupted response', async () => {
  const { app, saved, view } = harness();
  const requests = [];
  app.API.refund = async payload => {
    requests.push(payload);
    if (requests.length === 1) throw new Error('Interrupted response');
    return { status: 'pending' };
  };
  const page = view();
  await app.routes.registrations(page);
  assert.match(page.innerHTML, /data-refund-form/);
  const button = { disabled: false };
  const form = {
    dataset: { refundForm: 'payment-1' },
    elements: { amount: { value: '20.00' }, reason: { value: 'Customer request' } },
    closest() { return this; },
    querySelector() { return button; },
  };
  await page.handlers.submit({ target: form, preventDefault() {} });
  assert.equal(saved.size, 1);
  const retryPage = view();
  await app.routes.registrations(retryPage);
  assert.match(retryPage.innerHTML, /Retry saved refund request/);
  const retryButton = {
    dataset: { refundRetry: 'payment-1' }, disabled: false,
    closest() { return this; },
  };
  await retryPage.handlers.click({ target: retryButton });
  assert.equal(requests.length, 2);
  assert.equal(requests[0].reference, requests[1].reference);
  assert.equal(requests[0].amount, 2000);
  assert.equal(saved.size, 0);
});

test('admin does not submit a refund without retry storage', async () => {
  const { app, storage, view } = harness();
  let submissions = 0;
  app.API.refund = async () => { submissions++; };
  const page = view();
  await app.routes.registrations(page);
  storage.setItem = () => { throw new Error('Storage disabled'); };
  const form = {
    dataset: { refundForm: 'payment-1' },
    elements: { amount: { value: '20.00' }, reason: { value: 'Customer request' } },
    closest() { return this; },
    querySelector() { return { disabled: false }; },
  };
  await page.handlers.submit({ target: form, preventDefault() {} });
  assert.equal(submissions, 0);
});
