/** Saving a shop to its account: the per-shop store and the routes over it. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { createShopStore, runShopOperation, MAX_SHOP_BYTES } from '../src/shop-store.js';
import { handleShopRequest } from '../src/shop-routes.js';
import { createSummary } from '../../js/shop-summary.js';

const PHONE = 'device-phone';
const TABLET = 'device-tablet';

function newStore(extra = {}) {
  const db = new DatabaseSync(':memory:');
  const sql = {
    exec(text, ...args) {
      const statement = db.prepare(text);
      // Durable Object storage runs a statement on exec; node:sqlite needs a call.
      return /^\s*SELECT/i.test(text) ? statement.all(...args) : (statement.run(...args), []);
    },
  };
  const transaction = (fn) => {
    db.exec('BEGIN');
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };
  return createShopStore({ sql, transaction, clock: () => 1000, ...extra });
}

const product = (id, quantity) => ({ store: 'products', id, record: { id, name: id, variants: [{ quantity }] } });
const sale = (id, total) => ({ store: 'sales', id, record: { id, total } });

function summaryOf(changes) {
  const s = createSummary();
  for (const c of changes) s.add(c.store, c.record);
  return s.result();
}

function upload(store, device, changes, replace) {
  const { gen } = store.begin({ device, replace });
  store.push({ device, gen, pushNo: 1, changes });
  assert.equal(store.commit({ device, gen, summary: summaryOf(changes) }).committed, true);
  return gen;
}

const idsIn = (store) => store.pull({}).rows.map((r) => r.id);
const code = (expected) => (err) => err.code === expected;

test('an upload is invisible until its totals match, then it is the live copy', () => {
  const store = newStore();
  const changes = [product('p1', 5), sale('s1', 120.5)];
  const { gen } = store.begin({ device: PHONE });
  store.push({ device: PHONE, gen, pushNo: 1, changes });
  assert.deepEqual(store.status(), { exists: false });

  const wrong = summaryOf([product('p1', 5), sale('s1', 120.4)]);
  assert.equal(store.commit({ device: PHONE, gen, summary: wrong }).committed, false);
  assert.equal(store.status().exists, false);

  assert.equal(store.commit({ device: PHONE, gen, summary: summaryOf(changes) }).committed, true);
  assert.equal(store.status().counts.products, 1);
  assert.equal(store.commit({ device: PHONE, gen, summary: {} }).committed, true, 'a repeated commit is harmless');
});

test('a failed or abandoned re-upload leaves the previous copy as it was', () => {
  const store = newStore();
  upload(store, PHONE, [product('p1', 5)]);
  const { gen } = store.begin({ device: PHONE });
  store.push({ device: PHONE, gen, pushNo: 1, changes: [product('other', 1)] });
  assert.deepEqual(idsIn(store), ['p1']);
});

test('a late or repeated push never overwrites newer data', () => {
  const store = newStore();
  const gen = upload(store, PHONE, [product('p1', 5)]);
  store.push({ device: PHONE, gen, pushNo: 3, changes: [product('p1', 3)] });
  assert.equal(store.push({ device: PHONE, gen, pushNo: 2, changes: [product('p1', 4)] }).applied, false);
  assert.equal(store.push({ device: PHONE, gen, pushNo: 3, changes: [product('p1', 9)] }).applied, false);
  assert.equal(store.pull({}).rows[0].record.variants[0].quantity, 3);
});

test('a deletion is saved', () => {
  const store = newStore();
  const gen = upload(store, PHONE, [product('p1', 5), product('p2', 1)]);
  store.push({ device: PHONE, gen, pushNo: 2, changes: [{ store: 'products', id: 'p1', record: null }] });
  assert.deepEqual(idsIn(store), ['p2']);
});

test('a second device cannot write unless it takes over, and then the first is told', () => {
  const store = newStore();
  const gen = upload(store, PHONE, [product('p1', 5)]);
  assert.throws(() => store.begin({ device: TABLET }), code('OTHER_DEVICE'));
  assert.throws(() => store.push({ device: TABLET, gen, pushNo: 9, changes: [] }), code('OTHER_DEVICE'));
  upload(store, TABLET, [product('p1', 4)], true);
  assert.throws(() => store.push({ device: PHONE, gen, pushNo: 9, changes: [] }), code('OTHER_DEVICE'));
});

test('a deleted copy stays deleted when the device pushes again', () => {
  const store = newStore();
  const gen = upload(store, PHONE, [product('p1', 5)]);
  store.remove();
  assert.equal(store.status().exists, false);
  assert.throws(() => store.push({ device: PHONE, gen, pushNo: 5, changes: [] }), code('REMOVED'));
  assert.equal(store.begin({ device: PHONE }).gen, gen + 1);
});

test('a bad change refuses the whole batch', () => {
  const store = newStore();
  const gen = upload(store, PHONE, [product('p1', 5)]);
  for (const bad of [{ store: 'cloudSync', id: 'x', record: {} }, { store: 'sales', id: '', record: {} }, { store: 'sales', id: 'x' }]) {
    assert.throws(() => store.push({ device: PHONE, gen, pushNo: 2, changes: [product('p2', 1), bad] }), code('INVALID_REQUEST'));
  }
  assert.deepEqual(idsIn(store), ['p1']);
});

test('a shop at its size limit is refused', () => {
  let used = 0;
  const store = newStore({ size: () => used });
  const gen = upload(store, PHONE, [product('p1', 5)]);
  used = MAX_SHOP_BYTES + 1;
  assert.throws(() => store.push({ device: PHONE, gen, pushNo: 2, changes: [] }), code('SHOP_FULL'));
});

test('a large copy is read in pages, with nothing missed or repeated', () => {
  const store = newStore();
  const changes = Array.from({ length: 7 }, (_, i) => ({
    store: i % 2 ? 'sales' : 'products', id: `r${i}`, record: { id: `r${i}`, note: 'x'.repeat(400_000) },
  }));
  const { gen } = store.begin({ device: PHONE });
  changes.forEach((c, i) => store.push({ device: PHONE, gen, pushNo: i + 1, changes: [c] }));
  store.commit({ device: PHONE, gen, summary: summaryOf(changes) });
  const seen = [];
  let after;
  let pages = 0;
  do {
    const page = store.pull({ after });
    seen.push(...page.rows.map((r) => r.id));
    after = page.next;
    pages += 1;
  } while (after);
  assert.ok(pages > 1);
  assert.deepEqual(seen.sort(), changes.map((c) => c.id).sort());
});

/* ---- routes ---- */

function call(path, { method = 'POST', body = {}, headers = {}, who = { googleSub: 'g1', licensed: true }, enabled = true } = {}) {
  const ran = [];
  const request = new Request(`https://shop.test${path}`, {
    method,
    headers: { cookie: 'storehub_session=tok', ...(method === 'POST' ? { 'content-type': 'application/json' } : {}), ...headers },
    body: method === 'POST' ? JSON.stringify(body) : undefined,
  });
  const deps = {
    enabled,
    identify: async (token) => (token === 'tok' ? who : null),
    run: async (sub, operation) => { ran.push([sub, operation]); return { status: 200, body: { ok: true } }; },
  };
  return handleShopRequest(request, deps).then(async (res) => ({ status: res.status, body: await res.json(), ran }));
}

test('the account comes from the session and nothing else', async () => {
  const res = await call('/api/shop/push', { body: { googleSub: 'someone-else' } });
  assert.deepEqual(res.ran, [['g1', 'push']]);
  const none = await call('/api/shop/push', { headers: { cookie: '' } });
  assert.equal(none.status, 401);
  assert.deepEqual(none.ran, []);
});

test('a device holding another account\'s shop is stopped', async () => {
  const res = await call('/api/shop/push', { headers: { 'x-shop-account': 'g2' } });
  assert.equal(res.body.error.code, 'ACCOUNT_CHANGED');
  assert.deepEqual(res.ran, []);
});

test('another site cannot post with the owner\'s cookie', async () => {
  assert.equal((await call('/api/shop/remove', { headers: { origin: 'https://evil.test' } })).status, 403);
  assert.equal((await call('/api/shop/remove', { headers: { 'content-type': 'text/plain' } })).status, 415);
});

test('without a licence, or switched off, writing stops but the owner can still read and delete', async () => {
  for (const opts of [{ who: { googleSub: 'g1', licensed: false } }, { enabled: false }]) {
    for (const op of ['begin', 'push', 'commit']) assert.deepEqual((await call(`/api/shop/${op}`, opts)).ran, []);
    for (const op of ['pull', 'remove']) assert.equal((await call(`/api/shop/${op}`, opts)).status, 200);
  }
});

test('an unknown path or method is refused', async () => {
  assert.equal((await call('/api/shop/other')).status, 404);
  assert.equal((await call('/api/shop/push', { method: 'GET' })).status, 404);
});

test('errors cross as codes, not exceptions', () => {
  const store = newStore();
  assert.equal(runShopOperation(store, 'push', '{bad').status, 400);
  assert.equal(runShopOperation(store, 'constructor', '{}').status, 400);
  assert.equal(runShopOperation(store, 'pull', '{}').body.error.code, 'REMOVED');
});
