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

const V = 2;
const shelf = (quantity) => [{ size: 'M', color: '', quantity }];
const product = (id, quantity) => ({ store: 'products', id, record: { id, name: id, price: 10, variants: shelf(quantity) } });
const lot = (id, productId, quantity, costPrice, createdAt) => ({
  store: 'stockBatches', id, record: { id, productId, variantKey: 'M|', quantity, costPrice, createdAt },
});
const sale = (id, productId, qty, takes = [], extra = {}) => ({
  store: 'sales', id,
  record: {
    id, receiptNo: `R-${id}`, total: qty * 10, costTotal: 0,
    items: [{ productId, size: 'M', color: '', qty, price: 10 }],
    stockBatchesConsumed: takes.map(([batchId, n, costPrice]) => ({ batchId, qty: n, costPrice, lineIndex: 0 })),
  },
  ...extra,
});
const refund = (id, saleId, productId, qty) => ({
  store: 'refunds', id,
  record: { id, originalSaleId: saleId, originalReceiptNo: `R-${saleId}`, totalRefunded: qty * 10, items: [{ productId, size: 'M', color: '', qty, lineIndex: 0 }] },
});
const move = (id, by) => ({ store: 'products', id, patch: { variants: [{ key: 'M|', by }] } });
const moveLot = (id, by) => ({ store: 'stockBatches', id, patch: { by } });

function summaryOf(changes) {
  const s = createSummary();
  for (const c of changes) s.add(c.store, c.record);
  return s.result();
}

/** A shop that is live, with both devices on it. */
function shopWith(changes, extra) {
  const store = newStore(extra);
  const { gen } = store.begin({ v: V, device: PHONE, name: 'phone' });
  store.push({ v: V, device: PHONE, gen, pushNo: 1, changes });
  assert.equal(store.commit({ device: PHONE, gen, summary: summaryOf(changes) }).committed, true);
  store.join({ v: V, device: TABLET, name: 'tablet' });
  const numbers = { [PHONE]: 1, [TABLET]: 0 };
  const send = (device, ...list) => store.push({ v: V, device, gen, pushNo: (numbers[device] += 1), changes: list });
  const all = () => new Map(store.pull({ device: PHONE }).rows.filter((r) => r.record).map((r) => [r.id, r]));
  const left = (id) => {
    const r = all().get(id).record;
    return r.variants ? r.variants[0].quantity : r.quantity;
  };
  const notes = () => store.pull({ device: PHONE }).notes;
  return { store, gen, send, all, left, notes };
}
const code = (expected) => (err) => err.code === expected;

test('an upload is invisible until its totals match, then it is the live copy', () => {
  const store = newStore();
  const changes = [product('p1', 5), sale('s1', 'p1', 1)];
  const { gen } = store.begin({ v: V, device: PHONE });
  store.push({ v: V, device: PHONE, gen, pushNo: 1, changes });
  assert.deepEqual(store.status(), { exists: false });
  assert.equal(store.commit({ device: PHONE, gen, summary: summaryOf([changes[0]]) }).committed, false);
  assert.equal(store.status().exists, false);
  assert.equal(store.commit({ device: PHONE, gen, summary: summaryOf(changes) }).committed, true);
  assert.equal(store.status().counts.products, 1);
  assert.equal(store.commit({ device: PHONE, gen, summary: {} }).committed, true, 'a repeated commit is harmless');
});

test('an existing copy is replaced only when asked, and an abandoned upload changes nothing', () => {
  const { store, all } = shopWith([product('p1', 5)]);
  assert.throws(() => store.begin({ v: V, device: TABLET }), code('COPY_EXISTS'));
  const { gen, pushNo } = store.begin({ v: V, device: TABLET, replace: true });
  store.push({ v: V, device: TABLET, gen, pushNo: pushNo + 1, changes: [product('other', 1)] });
  assert.deepEqual([...all().keys()], ['p1']);
});

test('movements add up, and a repeated request moves nothing twice', () => {
  const { store, gen, send, left } = shopWith([product('p1', 10)]);
  send(PHONE, move('p1', -2));
  send(TABLET, move('p1', -3));
  assert.equal(left('p1'), 5);
  assert.equal(store.push({ v: V, device: TABLET, gen, pushNo: 1, changes: [move('p1', -3)] }).applied, false);
  assert.equal(left('p1'), 5);
});

test('a price changed on one device and stock moved on the other both stand', () => {
  const { send, all } = shopWith([product('p1', 10)]);
  send(PHONE, { store: 'products', id: 'p1', patch: { set: { price: 12 } } });
  send(TABLET, { store: 'products', id: 'p1', patch: { set: { name: 'new' }, variants: [{ key: 'M|', by: -1 }] } });
  const { price, name, variants } = all().get('p1').record;
  assert.deepEqual([price, name, variants[0].quantity], [12, 'new', 9]);
});

test('the last piece sold on two devices: both sales stay, the shelf is zero, the owner is told', () => {
  const { send, left, notes, all } = shopWith([product('p1', 1), lot('l1', 'p1', 1, 4, '1')]);
  send(PHONE, move('p1', -1), moveLot('l1', -1), sale('s1', 'p1', 1, [['l1', 1, 4]]));
  assert.deepEqual(notes(), []);
  send(TABLET, move('p1', -1), moveLot('l1', -1), sale('s2', 'p1', 1, [['l1', 1, 4]]));
  assert.deepEqual([left('p1'), left('l1')], [0, 0]);
  assert.ok(all().has('s1') && all().has('s2'));
  const [note] = notes();
  assert.deepEqual([note.kind, note.qty, note.receipts, note.from], ['short', 1, ['R-s2'], 'tablet']);

  // Refunding one of the two brings back a piece that never existed.
  send(PHONE, move('p1', 1), moveLot('l1', 1), refund('r1', 's2', 'p1', 1));
  assert.deepEqual([left('p1'), left('l1')], [0, 0]);
  assert.deepEqual(notes(), []);
});

test('two devices that sold from one lot: the second takes from the next lot, at its cost', () => {
  const { send, left, all, notes } = shopWith([product('p1', 6), lot('l1', 'p1', 1, 4, '1'), lot('l2', 'p1', 5, 7, '2')]);
  send(PHONE, move('p1', -1), moveLot('l1', -1), sale('s1', 'p1', 1, [['l1', 1, 4]]));
  send(TABLET, move('p1', -1), moveLot('l1', -1), sale('s2', 'p1', 1, [['l1', 1, 4]]));
  assert.deepEqual([left('p1'), left('l1'), left('l2')], [4, 0, 4]);
  const s2 = all().get('s2').record;
  assert.deepEqual([s2.stockBatchesConsumed[0].batchId, s2.costTotal, s2.items[0].costPrice], ['l2', 7, 7]);
  assert.equal(all().get('s1').record.stockBatchesConsumed[0].batchId, 'l1');
  assert.deepEqual(notes(), []);
});

test('one invoice edited on two devices: the first edit stands, the second is undone with its stock', () => {
  const { store, gen, send, left, notes, all } = shopWith([product('p1', 10), lot('l1', 'p1', 10, 4, '1'), sale('s1', 'p1', 1, [['l1', 1, 4]])]);
  const baseRev = all().get('s1').rev;
  send(PHONE, move('p1', -1), moveLot('l1', -1), sale('s1', 'p1', 2, [['l1', 2, 4]], { baseRev }));
  const answer = send(TABLET, move('p1', -4), moveLot('l1', -4), sale('s1', 'p1', 5, [['l1', 5, 4]], { baseRev }));
  assert.deepEqual(answer.refused, ['s1']);
  assert.equal(all().get('s1').record.items[0].qty, 2);
  assert.deepEqual([left('p1'), left('l1')], [9, 9]);
  assert.deepEqual([notes()[0].kind, notes()[0].asked], ['edit', 50]);
  // The device that was refused hears of the invoice that stands.
  assert.ok(store.pull({ device: TABLET, gen, after: { rev: baseRev + 1 } }).rows.some((r) => r.id === 's1'));
});

test('one piece refunded on two devices comes back once', () => {
  const { send, left, notes, all } = shopWith([product('p1', 3), lot('l1', 'p1', 3, 4, '1'), sale('s1', 'p1', 1, [['l1', 1, 4]])]);
  send(PHONE, move('p1', 1), moveLot('l1', 1), refund('r1', 's1', 'p1', 1));
  send(TABLET, move('p1', 1), moveLot('l1', 1), refund('r2', 's1', 'p1', 1));
  assert.deepEqual([left('p1'), left('l1')], [4, 4]);
  assert.ok(all().has('r1') && !all().has('r2'));
  assert.equal(notes()[0].kind, 'refund');
});

test('a product deleted on one device stays deleted; the sale made on the other stays too', () => {
  const { send, all } = shopWith([product('p1', 3)]);
  send(PHONE, { store: 'products', id: 'p1', record: null });
  send(TABLET, move('p1', -1), sale('s1', 'p1', 1));
  assert.ok(!all().has('p1') && all().has('s1'));
});

test('each device has its own letter, never handed out again', () => {
  const { store, gen } = shopWith([product('p1', 1)]);
  assert.deepEqual(store.status().devices.map((d) => d.letter), ['A', 'B']);
  store.leave({ device: PHONE, other: TABLET });
  assert.throws(() => store.pull({ device: TABLET, gen }), code('DEVICE_REMOVED'));
  assert.equal(store.join({ v: V, device: 'device-third', name: 'x' }).letter, 'C');
  assert.equal(store.join({ v: V, device: PHONE, name: 'x' }).letter, 'A');
});

test('a note goes when the owner has dealt with it', () => {
  const { store, send, notes } = shopWith([product('p1', 0)]);
  send(TABLET, move('p1', -1));
  store.dismiss({ device: PHONE, note: notes()[0].id });
  assert.deepEqual(notes(), []);
});

test('a deleted copy stays deleted when a device pushes again', () => {
  const { store, gen } = shopWith([product('p1', 5)]);
  store.remove();
  assert.equal(store.status().exists, false);
  assert.throws(() => store.push({ v: V, device: PHONE, gen, pushNo: 5, changes: [] }), code('REMOVED'));
  assert.equal(store.begin({ v: V, device: PHONE }).gen, gen + 1);
});

test('a bad change refuses the whole batch, and an old app is told to update', () => {
  const { store, gen, send, all } = shopWith([product('p1', 5)]);
  const bad = [
    { store: 'cloudSync', id: 'x', record: {} }, { store: 'sales', id: '', record: {} }, { store: 'sales', id: 'x' },
    { store: 'sales', id: 'x', patch: {} }, { store: 'products', id: 'p1', patch: { variants: [null] } },
  ];
  for (const b of bad) assert.throws(() => send(PHONE, product('p2', 1), b), code('INVALID_REQUEST'));
  assert.ok(!all().has('p2'));
  assert.throws(() => store.push({ device: PHONE, gen, pushNo: 99, changes: [] }), code('UPDATE_APP'));
});

test('a shop at its size limit is refused', () => {
  let used = 0;
  const { send } = shopWith([product('p1', 5)], { size: () => used });
  used = MAX_SHOP_BYTES + 1;
  assert.throws(() => send(PHONE), code('SHOP_FULL'));
});

test('a large copy is read in pages, with nothing missed or repeated', () => {
  const store = newStore();
  const changes = Array.from({ length: 7 }, (_, i) => ({
    store: i % 2 ? 'sales' : 'products', id: `r${i}`, record: { id: `r${i}`, note: 'x'.repeat(400_000) },
  }));
  const { gen } = store.begin({ v: V, device: PHONE });
  // Rows sharing one revision must page as well as rows that do not.
  store.push({ v: V, device: PHONE, gen, pushNo: 1, changes: changes.slice(0, 4) });
  changes.slice(4).forEach((c, i) => store.push({ v: V, device: PHONE, gen, pushNo: i + 2, changes: [c] }));
  store.commit({ device: PHONE, gen, summary: summaryOf(changes) });
  const seen = [];
  let page = { next: null };
  let pages = 0;
  do {
    page = store.pull({ device: PHONE, gen, after: page.next });
    seen.push(...page.rows.map((r) => r.id));
    pages += 1;
  } while (page.more);
  assert.ok(pages > 1);
  assert.deepEqual(seen.sort(), changes.map((c) => c.id).sort());
  assert.equal(store.pull({ device: PHONE, gen, after: page.next }).rows.length, 0);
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
    for (const op of ['begin', 'push', 'commit', 'join']) assert.deepEqual((await call(`/api/shop/${op}`, opts)).ran, []);
    for (const op of ['pull', 'remove', 'leave', 'dismiss']) assert.equal((await call(`/api/shop/${op}`, opts)).status, 200);
  }
});

test('the live line opens only for this site and a signed-in owner', async () => {
  const open = (headers) => handleShopRequest(new Request('https://shop.test/api/shop/live', { headers }), {
    enabled: true,
    identify: async (token) => (token === 'tok' ? { googleSub: 'g1', licensed: true } : null),
    run: async () => assert.fail('not an operation'),
    listen: async (sub) => new Response(sub),
  });
  const good = { cookie: 'storehub_session=tok', upgrade: 'websocket', origin: 'https://shop.test' };
  assert.equal(await (await open(good)).text(), 'g1');
  assert.equal((await open({ ...good, origin: 'https://evil.test' })).status, 403);
  assert.equal((await open({ ...good, cookie: '' })).status, 401);
});

test('an unknown path or method is refused', async () => {
  assert.equal((await call('/api/shop/other')).status, 404);
  assert.equal((await call('/api/shop/push', { method: 'GET' })).status, 404);
});

test('errors cross as codes, not exceptions', () => {
  const store = newStore();
  assert.equal(runShopOperation(store, 'push', '{bad').status, 400);
  assert.equal(runShopOperation(store, 'constructor', '{}').status, 400);
  assert.equal(runShopOperation(store, 'pull', JSON.stringify({ device: PHONE })).body.error.code, 'REMOVED');
});
