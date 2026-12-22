/**
 * Store Hub — several devices of one shop, selling at the same time.
 *
 *   node tests/multi-device.test.mjs [rounds] [seed]
 *
 * Every device is a thread with its own database running the real app code; the
 * server is the real store. Devices go offline, lose answers, and sell, refund,
 * edit and restock the same few pieces at random. Afterwards everything must
 * agree: the devices with each other, the shelf with the invoices.
 */
import { Worker } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { createShopStore, runShopOperation } from '../server/src/shop-store.js';

const ROUNDS = Number(process.argv[2]) || 6;
const SEED = Number(process.argv[3]) || 1;
const MEDIA = new Set(['image', 'logo']);

let passed = 0;
let failed = 0;
function ok(label, condition, detail = '') {
  if (condition) { passed += 1; return; }
  failed += 1;
  console.log(`  FAIL  ${label}${detail ? `  (${detail})` : ''}`);
}

function random(seed) {
  let a = seed * 2654435761;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function newServer() {
  const sqlite = new DatabaseSync(':memory:');
  const exec = (text, ...args) => {
    const statement = sqlite.prepare(text);
    return /^\s*SELECT/i.test(text) ? statement.all(...args) : (statement.run(...args), []);
  };
  return createShopStore({
    sql: { exec },
    transaction(fn) {
      sqlite.exec('BEGIN');
      try { const out = fn(); sqlite.exec('COMMIT'); return out; } catch (e) { sqlite.exec('ROLLBACK'); throw e; }
    },
  });
}

async function newDevice(server) {
  const worker = new Worker(new URL('./multi-device.worker.mjs', import.meta.url));
  const waiting = new Map();
  let n = 0;
  await new Promise((resolve, reject) => {
    worker.on('error', reject);
    worker.on('message', (m) => {
      if ('ready' in m) resolve();
      else if (m.ask) worker.postMessage({ answer: m.ask, body: runShopOperation(server, m.operation, m.text).body });
      else {
        waiting.get(m.done)(m);
        waiting.delete(m.done);
      }
    });
  });
  const device = (act, arg) => new Promise((resolve) => {
    n += 1;
    waiting.set(n, (m) => resolve(m.error ? { error: m.error } : m.value));
    worker.postMessage({ act, arg, id: n });
  });
  device.end = () => worker.terminate();
  return device;
}

const canonical = (v) => {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.keys(v).filter((k) => !MEDIA.has(k) && v[k] !== undefined).sort().map((k) => [k, canonical(v[k])]));
  }
  return v;
};
const flat = (data) => {
  const out = new Map();
  for (const [store, rows] of Object.entries(data)) {
    for (const row of rows) out.set(`${store}|${row.id ?? row.key}`, JSON.stringify(canonical(row)));
  }
  return out;
};
const differences = (a, b) => [...new Set([...a.keys(), ...b.keys()])].filter((k) => a.get(k) !== b.get(k));

async function play(seed) {
  const rnd = random(seed);
  const int = (n) => Math.floor(rnd() * n);
  const server = newServer();
  const devices = await Promise.all([1, 2, 3].map(() => newDevice(server)));
  const names = ['قميص', 'بنطلون'];
  const START = 6;

  for (const name of names) await devices[0]('product', { name, quantity: START });
  await devices[0]('start');
  await devices[1]('open');
  await devices[2]('open');
  ok(`${seed}: every device starts with the shop`, (await devices[2]('data')).products.length === 2);

  const errors = new Set();
  for (let step = 0; step < 90; step += 1) {
    const device = devices[int(3)];
    const name = names[int(2)];
    const size = ['M', 'L'][int(2)];
    const pick = int(1000);
    const roll = rnd();
    let act;
    if (roll < 0.34) act = ['sell', { name, size, qty: 1 + int(2) }];
    else if (roll < 0.42) act = ['refund', { pick }];
    else if (roll < 0.5) act = ['edit', { pick, qty: 1 + int(3) }];
    else if (roll < 0.55) act = ['restock', { name, size, qty: 1 + int(4), unitCost: 10 + int(20) }];
    else if (roll < 0.58) act = ['price', { name, price: 40 + int(30) }];
    else if (roll < 0.61) act = ['rename', { name, note: `c${int(9)}` }];
    else if (roll < 0.63) act = ['settings', { storeName: `s${int(9)}` }];
    else if (roll < 0.75) act = ['net', { offline: rnd() < 0.6, lose: rnd() < 0.5 ? 0.4 : 0 }];
    else act = ['sync'];
    // Not waited for now and then, so selling and syncing overlap.
    const done = device(...act).then((r) => { if (r?.error) errors.add(r.error); });
    if (rnd() < 0.7) await done;
  }

  for (const d of devices) await d('net', { offline: false, lose: 0 });
  for (let i = 0; i < 4; i += 1) for (const d of devices) await d('sync');

  const states = await Promise.all(devices.map((d) => d('state')));
  ok(`${seed}: nothing is left unsent`, states.every((s) => s.on && s.pending === 0), JSON.stringify(states.map((s) => [s.on, s.stopped, s.pending])));
  const data = await Promise.all(devices.map((d) => d('data')));
  const views = data.map(flat);
  for (const i of [1, 2]) {
    const off = differences(views[0], views[i]);
    ok(`${seed}: device ${i + 1} equals device 1`, off.length === 0, off.slice(0, 3).map((k) => `${k}\n${views[0].get(k)}\n${views[i].get(k)}`).join('\n'));
  }

  // The shelf: what came in, less what the standing invoices sold, plus what came
  // back, plus the pieces that were sold twice and are on the owner's list.
  const { products, sales, refunds, purchases, stockBatches } = data[0];
  const { notes } = states[0];
  for (const p of products) {
    for (const v of p.variants) {
      const count = (items) => items.filter((it) => (it.productId || p.id) === p.id && (it.size || '') === v.size).reduce((t, it) => t + it.qty, 0);
      const arrived = START + purchases.filter((x) => x.productId === p.id).reduce((t, x) => t + count(x.lines), 0);
      const sold = sales.reduce((t, s) => t + count(s.items), 0);
      const back = refunds.reduce((t, r) => t + count(r.items), 0);
      const short = notes.filter((n) => n.kind === 'short' && n.productId === p.id && n.size === v.size).reduce((t, n) => t + n.qty, 0);
      const lots = stockBatches.filter((b) => b.productId === p.id && b.variantKey === `${v.size}|`).reduce((t, b) => t + b.quantity, 0);
      const line = `arrived ${arrived} sold ${sold} back ${back} short ${short} lots ${lots} shelf ${v.quantity}`;
      ok(`${seed}: ${p.name} ${v.size} adds up`, v.quantity === arrived - sold + back + short, line);
      ok(`${seed}: ${p.name} ${v.size} shelf equals its lots`, v.quantity === lots, line);
      ok(`${seed}: ${p.name} ${v.size} is never below zero`, v.quantity >= 0, line);
    }
  }
  for (const s of sales) {
    const cost = s.items.reduce((t, it) => t + Math.round(it.costTotal * 100), 0);
    if (cost !== Math.round(s.costTotal * 100)) ok(`${seed}: invoice cost`, false, JSON.stringify(s));
  }
  const numbers = sales.map((s) => s.receiptNo);
  ok(`${seed}: no receipt number is used twice`, new Set(numbers).size === numbers.length, numbers.sort().join(' '));
  for (const d of devices) await d.end();
  return { sales: sales.length, refunds: refunds.length, notes: notes.map((n) => n.kind), errors: [...errors] };
}

for (let seed = SEED; seed < SEED + ROUNDS; seed += 1) {
  const r = await play(seed);
  if (process.argv[2]) console.log(seed, r.sales, r.refunds, r.notes.join(','), r.errors.join(' | '));
}
console.log(`\nmulti-device: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
