/**
 * Store Hub — saving the shop to the owner's account.
 *
 *   node tests/cloud-sync.test.mjs
 *
 * The device side (js/cloud-sync.js over the real js/db.js) talking to the real
 * server store (server/src/shop-store.js) on SQLite. Only the network between
 * them is a double, so it can be cut at any point.
 */
import { DatabaseSync } from 'node:sqlite';
import { createFakeIndexedDB } from './fake-indexeddb.mjs';
import { createShopStore, runShopOperation } from '../server/src/shop-store.js';

globalThis.indexedDB = createFakeIndexedDB();
const db = await import('../js/db.js');
const cloud = await import('../js/cloud-sync.js');
const outbox = await import('../js/cloud-outbox.js');
const { CloudError } = await import('../js/cloud-client.js');
const { readAllStores } = await import('../js/data-transfer.js');

let passed = 0;
let failed = 0;
function ok(label, condition, detail = '') {
  if (condition) { passed += 1; return; }
  failed += 1;
  console.log(`  FAIL  ${label}${detail ? `  (${detail})` : ''}`);
}
const eq = (label, a, b) => ok(label, JSON.stringify(a) === JSON.stringify(b), `${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`);

/* ---- the server, and a network that can be cut ---- */

function newServer() {
  const sqlite = new DatabaseSync(':memory:');
  const exec = (text, ...args) => {
    const statement = sqlite.prepare(text);
    return /^\s*SELECT/i.test(text) ? statement.all(...args) : (statement.run(...args), []);
  };
  const store = createShopStore({
    sql: { exec },
    transaction(fn) {
      sqlite.exec('BEGIN');
      try { const out = fn(); sqlite.exec('COMMIT'); return out; } catch (e) { sqlite.exec('ROLLBACK'); throw e; }
    },
  });
  store.rows = () => sqlite.prepare(`SELECT store, id, body FROM shop_rows WHERE body <> 'null'
    AND gen = (SELECT json_extract(value, '$.gen') FROM shop_meta WHERE key = 'live')`).all();
  return store;
}

let server = newServer();
let signedInAs = 'owner';
const net = { cut: () => false, loseAnswer: () => false, sent: [], before: async () => {} };

async function call(operation, body, account) {
  const text = JSON.stringify(body ?? {});
  await net.before(operation);
  if (net.cut(operation)) throw new CloudError('OFFLINE');
  if (account && account !== signedInAs) throw new CloudError('ACCOUNT_CHANGED');
  net.sent.push({ operation, text });
  const { body: answer } = runShopOperation(server, operation, text);
  if (net.loseAnswer(operation)) throw new CloudError('OFFLINE');
  if (!answer.ok) throw new CloudError(answer.error.code);
  return JSON.parse(JSON.stringify(answer));
}
cloud.setCloudClientForTesting({
  status: () => call('status'),
  begin: (b, a) => call('begin', b, a),
  push: (b, a) => call('push', b, a),
  commit: (b, a) => call('commit', b, a),
  pull: (b, a) => call('pull', b, a),
  join: (b, a) => call('join', b, a),
  leave: (b, a) => call('leave', b, a),
  dismiss: (b, a) => call('dismiss', b, a),
  remove: (a) => call('remove', {}, a),
});
const calm = () => { net.cut = () => false; net.loseAnswer = () => false; net.before = async () => {}; net.sent = []; };

/** The saved copy, as { store: { id: record } }. */
function saved() {
  const out = {};
  // Straight from the table: looking must not register a device.
  for (const { store, id, body } of server.rows()) (out[store] ||= {})[id] = JSON.parse(body);
  return out;
}

const noImages = (k, v) => (k === 'image' || k === 'logo' ? undefined : v);
/** True when the account holds exactly what the device holds, pictures aside. */
async function matches() {
  const mine = {};
  for (const [store, rows] of Object.entries(await readAllStores())) {
    for (const row of rows) (mine[store] ||= {})[row.id ?? row.key] = row;
  }
  const flat = (x) => JSON.stringify(Object.entries(x).sort().map(([s, r]) => [s, Object.entries(r).sort()]), noImages);
  return flat(mine) === flat(saved());
}

const PICTURE = 'data:image/png;base64,AAAA';
async function addProduct(name, quantity) {
  const product = await db.saveProduct({
    name, price: 50, costPrice: 20, image: PICTURE, category: 'x',
    variants: [{ size: 'M', color: 'أحمر', quantity }],
  });
  const saved = (await db.listProducts()).find((p) => p.name === name) || product;
  if (!(await db.listStockBatches()).some((b) => b.productId === saved.id)) await db.createInitialStockBatches(saved);
  return saved;
}
const sell = (p, qty = 1) => db.createSale({
  items: [{ productId: p.id, name: p.name, size: 'M', color: 'أحمر', qty, price: 50, costPrice: 20 }],
  paymentMethod: 'cash',
});
const state = () => outbox.readCloudState();

/* ---- 1 · first upload ---- */

const shirt = await addProduct('قميص', 10);
await sell(shirt);
await db.saveSettings({ storeName: 'محل أحمد', logo: PICTURE });
eq('nothing is sent before the owner agrees', net.sent.length, 0);
await cloud.saveNow();
eq('even when saving is asked for', net.sent.length, 0);

await cloud.startSaving({ account: 'owner' });
ok('the first copy equals the shop', await matches());
ok('no picture leaves the device', !net.sent.some((r) => r.text.includes('data:image')));
eq('nothing is left waiting', (await state()).pending, 0);
eq('and the status says so', [(await cloud.cloudStatus()).on, (await cloud.cloudStatus()).uploading], [true, false]);

/* ---- 2 · offline, then back ---- */

calm();
net.cut = () => true;
await sell(shirt, 2);
await sell(shirt);
await cloud.saveNow();
const waiting = await cloud.cloudStatus();
ok('offline sales wait on the device', waiting.pending > 0);
eq('and the reason is known', waiting.error, 'OFFLINE');
eq('the account still has only the first sale', Object.keys(saved().sales).length, 1);
calm();
await cloud.saveNow();
ok('when the internet is back they are all saved', await matches());
eq('three sales', Object.keys(saved().sales).length, 3);

/* ---- 3 · the mark belongs to the sale's own transaction ---- */

const before = JSON.stringify(await state());
await sell(shirt, 999).then(() => ok('overselling is refused', false), () => ok('overselling is refused', true));
eq('a refused sale leaves no mark', JSON.stringify(await state()), before);

/* ---- 4 · the answer is lost, and the record changes while being sent ---- */

calm();
net.loseAnswer = (op) => op === 'push';
await sell(shirt);
await cloud.saveNow();
calm();
await cloud.saveNow();
ok('a push whose answer was lost is sent again without harm', await matches());
eq('and not counted twice', Object.keys(saved().sales).length, 4);

calm();
await sell(shirt);
let once = true;
net.before = async (op) => {
  if (op === 'push' && once) { once = false; await sell(shirt); }
};
await cloud.saveNow();
ok('a sale made while another is being sent is saved too', await matches());

/* ---- 5 · deletions, refunds, restore from file ---- */

calm();
const old = await addProduct('قديم', 1);
await cloud.saveNow();
await db.deleteProduct(old.id);
await cloud.saveNow();
ok('a deleted product is deleted from the copy', !saved().products[old.id]);
const [first] = await db.listSales();
await db.refundSale(first.id, { reason: 'x' });
await cloud.saveNow();
ok('a refund is saved', Object.keys(saved().refunds || {}).length === 1 && (await matches()));

const file = await db.exportAll();
await db.importAll({ ...file, products: file.products.map((p) => ({ ...p, name: 'من الملف' })) });
ok('loading a file asks for a whole new copy', (await state()).reset);
await cloud.saveNow();
ok('which then equals the shop', await matches());

/* ---- 6 · a whole upload that breaks off ---- */

calm();
await db.importAll(file);
const good = JSON.stringify(saved());
net.cut = (op) => op === 'commit';
await cloud.saveNow();
eq('a broken-off upload leaves the previous copy', JSON.stringify(saved()), good);
await sell(shirt);
calm();
await cloud.saveNow();
ok('and the next try saves everything, with the sale in between', await matches());

/* ---- 7 · wrong account, signed out ---- */

calm();
signedInAs = 'someone-else';
await sell(shirt);
await cloud.saveNow();
eq('another account receives nothing', net.sent.filter((r) => r.operation !== 'status').length, 0);
ok('saving waits, it does not switch off', (await state()).on);
signedInAs = 'owner';
await cloud.saveNow();
ok('back on the right account, it goes on', await matches());

/* ---- 8 · wiping the device ---- */

calm();
const kept = JSON.stringify(saved());
await db.clearAll();
eq('wiping removes every shop record', Object.values(await readAllStores()).flat().length, 0);
await cloud.saveNow();
eq('but the copy on the account is untouched', JSON.stringify(saved()), kept);
eq('and saving is off, with the reason', [(await state()).on, (await state()).stopped], [false, 'WIPED']);
await addProduct('جديد', 1);
await cloud.saveNow();
eq('a new product does not replace the copy either', JSON.stringify(saved()), kept);

/* ---- 9 · opening the account's shop here ---- */

await cloud.openSharedShop({ account: 'owner' });
eq('the whole shop is back', (await db.listSales()).length, Object.keys(JSON.parse(kept).sales).length);
eq('with its name', (await db.getSettings()).storeName, 'محل أحمد');
ok('and saving goes on from here', (await state()).on && (await matches()));

await db.put('products', { ...(await db.listProducts())[0], image: PICTURE });
await cloud.saveNow();
await cloud.openSharedShop({ account: 'owner' });
ok('pictures already on the device stay', (await db.listProducts())[0].image === PICTURE);
const { readSafetySnapshot, _resetSafetySnapshotCache } = await import('../js/data-transfer.js');
_resetSafetySnapshotCache();
ok('and what was here is kept in the safety copy', Boolean(await readSafetySnapshot()));

calm();
const mine = JSON.stringify(await readAllStores());
net.cut = (op) => op === 'pull';
await cloud.openSharedShop({ account: 'owner' }).then(() => ok('a cut download fails', false), () => ok('a cut download fails', true));
eq('changes nothing on the device', JSON.stringify(await readAllStores()), mine);
eq('and is not tried again behind the owner', [(await state()).on, (await state()).stopped], [false, null]);
calm();
await cloud.openSharedShop({ account: 'owner' });

/* ---- 10 · another device ---- */

const V = 2;
const OTHER = 'another-device';
const inStock = async () => (await db.listProducts()).find((p) => db.stockOf(p) > 0);
let there = server.join({ v: V, device: OTHER, name: 'x' });
const target = await inStock();
const { size, color, quantity } = target.variants[0];
const tell = (...changes) => server.push({ v: V, device: OTHER, gen: there.gen, pushNo: (there.pushNo += 1), changes });
tell({ store: 'products', id: target.id, patch: { variants: [{ key: `${size}|${color}`, by: -1 }] } });
let heard = 0;
cloud.onCloudNews(() => { heard += 1; });
await cloud.saveNow();
eq('a piece sold there leaves the shelf here', (await db.get('products', target.id)).variants[0].quantity, quantity - 1);
eq('and the screens are told', heard, 1);

// A lost answer to the very first commit must not look like somebody else's copy.
calm();
await cloud.deleteCopy('owner');
eq('the owner can delete the copy', server.status().exists, false);
ok('without touching the shop', (await db.listSales()).length > 0);
net.loseAnswer = (op) => op === 'commit';
await cloud.startSaving({ account: 'owner' });
calm();
await cloud.saveNow();
ok('a first copy whose last answer was lost is finished', (await state()).on && (await state()).phase === 'live' && (await matches()));

// A file loaded on the other device replaces the shop; what was sold here meanwhile stays.
there = server.join({ v: V, device: OTHER, name: 'x' });
net.cut = () => true;
const own = await sell(await inStock());
calm();
const { createSummary } = await import('../js/shop-summary.js');
const fresh = server.begin({ v: V, device: OTHER, replace: true });
const record = { ...(await db.get('products', target.id)), name: 'من ملف' };
server.push({ v: V, device: OTHER, gen: fresh.gen, pushNo: (there.pushNo += 1), changes: [{ store: 'products', id: target.id, record }] });
const sum = createSummary();
sum.add('products', record);
server.commit({ device: OTHER, gen: fresh.gen, summary: sum.result() });
await cloud.saveNow();
await cloud.saveNow();
eq('the shop is the new one', (await db.get('products', target.id)).name, 'من ملف');
eq('with only the sale the server never had', (await db.listSales()).map((x) => x.id), [own.id]);
ok('and it reached the account', await matches());

server.leave({ device: OTHER, other: JSON.parse(net.sent.find((x) => x.operation === 'push').text).device });
await db.saveSettings({ storeName: 'اسم ثاني' });
await cloud.saveNow();
eq('a device taken off the shop stops, with the reason', [(await state()).on, (await state()).stopped], [false, 'DEVICE_REMOVED']);
await cloud.startSaving({ account: 'owner' });
eq('it cannot replace the shop silently', (await state()).stopped, 'COPY_EXISTS');
await cloud.startSaving({ account: 'owner', replace: true });
ok('only when the owner chooses to', await matches());
await cloud.stopSaving();
eq('switched off by the owner stays off', [(await state()).on, (await state()).stopped], [false, 'OWNER']);

/* ---- receipts ---- */

const day = '2026-12-22';
const receipts = ['20261222-0004', '20261222-B0009', '20261221-0012', null].map((receiptNo) => ({ receiptNo }));
eq('each device counts only its own numbers', [null, 'A', 'B', 'C'].map((l) => db.lastReceiptSeq(receipts, l, day)), [4, 4, 9, 0]);

/* ---- 11 · request size ---- */

const big = Array.from({ length: 1450 }, (_, i) => ({ store: 'sales', id: String(i), record: { n: 'x'.repeat(i === 7 ? 1_200_000 : 1500) } }));
const parts = cloud.splitChanges(big);
eq('splitting loses nothing', parts.flat().length, 1450);
ok('no request is too large, unless one record is', parts.every((p) => p.length === 1 || JSON.stringify(p).length < 1_100_000));

console.log(`\ncloud-sync: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
