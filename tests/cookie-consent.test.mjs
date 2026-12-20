import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const main = await readFile(new URL('../assets/js/main.js', import.meta.url), 'utf8');
const consent = main.slice(main.indexOf('  var COOKIE_CONSENT_KEY'), main.indexOf('  /* ---------- Mobile menu'));
const gtm = await readFile(new URL('../assets/js/gtm.js', import.meta.url), 'utf8');

function loadPage(storage = new Map(), { blocked = false, removeBlocked = false, callback = false } = {}) {
  const listeners = new Map();
  const scripts = [];
  let reloads = 0;
  const document = { activeElement: null };
  class Element {
    constructor() {
      this.listeners = new Map();
      this.dataset = {};
      this.attributes = {};
      this.hidden = false;
      this.open = false;
      this.classList = { add() {}, remove() {} };
    }
    addEventListener(name, fn) { this.listeners.set(name, fn); }
    click() { this.listeners.get('click')?.({}); }
    setAttribute(name, value) { this.attributes[name] = value; }
    removeAttribute(name) { delete this.attributes[name]; }
    focus() { document.activeElement = this; }
    showModal() { this.open = true; }
    close() { this.open = false; }
    appendChild(child) { this.child = child; }
    set src(value) { this.attributes.src = value; }
  }
  const panel = new Element();
  const decline = new Element();
  decline.dataset.cookieChoice = 'decline';
  const accept = new Element();
  accept.dataset.cookieChoice = 'accept';
  const temporary = new Element();
  const error = new Element();
  const map = new Element();
  map.dataset.cookieMap = 'https://maps.example.test';
  const mapNote = new Element();
  const footer = new Element();
  panel.querySelector = selector => ({
    "[data-cookie-choice='decline']": decline,
    '#cookie-consent-error': error,
    '.cookie-consent-temporary': temporary,
  })[selector];
  panel.querySelectorAll = () => [decline, accept];
  document.createElement = tag => tag === 'dialog' ? panel : new Element();
  document.body = new Element();
  document.documentElement = new Element();
  document.head = { appendChild: script => scripts.push(script) };
  document.querySelector = selector => ({
    '[data-cookie-map]': map,
    '.map-consent-note': mapNote,
    '.legal-links': footer,
    '.cancel-footer': null,
  })[selector];
  const window = {
    PH_SKIP_CALLBACK_ANALYTICS: callback,
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem(key, value) {
        if (blocked) throw new Error('Storage unavailable');
        storage.set(key, value);
      },
      removeItem(key) {
        if (removeBlocked) throw new Error('Storage unavailable');
        storage.delete(key);
      },
    },
    location: { reload() { reloads++; } },
    addEventListener(name, fn) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(fn);
    },
    dispatchEvent(event) { for (const fn of listeners.get(event.type) || []) fn(event); },
  };
  class CustomEvent {
    constructor(type, options = {}) { this.type = type; this.detail = options.detail; }
  }
  const context = vm.createContext({ window, document, CustomEvent, console: { warn() {} } });
  vm.runInContext(gtm, context);
  vm.runInContext(consent, context);
  return { window, panel, decline, accept, temporary, error, map, mapNote, footer, scripts, get reloads() { return reloads; } };
}

test('consent gates GTM and map, and acceptance persists', () => {
  const storage = new Map();
  const page = loadPage(storage);
  assert.equal(page.panel.open, true);
  assert.equal(page.scripts.length, 0);
  assert.equal(page.map.attributes.src, undefined);
  page.accept.click();
  assert.equal(page.panel.open, false);
  assert.equal(page.scripts.length, 1);
  assert.equal(page.map.attributes.src, 'https://maps.example.test');
  const next = loadPage(storage);
  assert.equal(next.panel.open, false);
  assert.equal(next.scripts.length, 1);
});

test('decline persists and withdrawal reloads active tags', () => {
  const storage = new Map();
  const page = loadPage(storage);
  page.decline.click();
  assert.equal(loadPage(storage).scripts.length, 0);
  page.footer.child.click();
  page.accept.click();
  page.footer.child.click();
  page.decline.click();
  assert.equal(page.reloads, 1);
  assert.equal(page.map.attributes.src, undefined);
  assert.equal(loadPage(storage).scripts.length, 0);
});

test('expired or outdated preferences do not enable optional services', () => {
  for (const saved of [
    { choice: 'accept', policy_version: '2026-12-19', saved_at: Date.now() - 181 * 24 * 60 * 60 * 1000 },
    { choice: 'accept', policy_version: 'old', saved_at: Date.now() },
  ]) {
    const page = loadPage(new Map([['ph_cookie_consent', JSON.stringify(saved)]]));
    assert.equal(page.panel.open, true);
    assert.equal(page.scripts.length, 0);
    assert.equal(page.map.attributes.src, undefined);
  }
});

test('a choice can be used for one page if storage is unavailable', () => {
  const page = loadPage(new Map(), { blocked: true });
  page.decline.click();
  assert.equal(page.panel.open, true);
  assert.equal(page.error.hidden, false);
  page.temporary.click();
  assert.equal(page.panel.open, false);
  assert.equal(page.scripts.length, 0);
  assert.equal(loadPage().panel.open, true);
});

test('temporary withdrawal clears a previously saved acceptance before reload', () => {
  const storage = new Map([['ph_cookie_consent', JSON.stringify({
    choice: 'accept', policy_version: '2026-12-19', saved_at: Date.now(),
  })]]);
  const page = loadPage(storage, { blocked: true });
  page.footer.child.click();
  page.decline.click();
  page.temporary.click();
  assert.equal(page.reloads, 1);
  assert.equal(storage.has('ph_cookie_consent'), false);
  assert.equal(loadPage(storage).panel.open, true);
});

test('withdrawal reports when stored acceptance cannot be cleared', () => {
  const storage = new Map([['ph_cookie_consent', JSON.stringify({
    choice: 'accept', policy_version: '2026-12-19', saved_at: Date.now(),
  })]]);
  const page = loadPage(storage, { blocked: true, removeBlocked: true });
  page.footer.child.click();
  page.decline.click();
  page.temporary.click();
  assert.equal(page.panel.open, true);
  assert.match(page.error.textContent, /could not disable active analytics/i);
  assert.equal(page.reloads, 0);
});

test('callback pages never load GTM even when consent is accepted', () => {
  const page = loadPage(new Map(), { callback: true });
  page.accept.click();
  assert.equal(page.scripts.length, 0);
});

test('withdrawal in another tab stops previously loaded tags', () => {
  const storage = new Map();
  const page = loadPage(storage);
  page.accept.click();
  const value = JSON.stringify({ choice: 'decline', policy_version: '2026-12-19', saved_at: Date.now() });
  page.window.dispatchEvent({ type: 'storage', key: 'ph_cookie_consent', newValue: value });
  assert.equal(page.reloads, 1);
  assert.equal(page.map.attributes.src, undefined);
});
