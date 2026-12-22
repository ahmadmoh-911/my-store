/** One device of tests/multi-device.test.mjs: its own database, the real app code. */
import { parentPort, workerData } from 'node:worker_threads';
import { createFakeIndexedDB } from './fake-indexeddb.mjs';
import './fake-localstorage.mjs';

globalThis.indexedDB = createFakeIndexedDB();
const db = await import('../js/db.js');
const cloud = await import('../js/cloud-sync.js');
const { readCloudState } = await import('../js/cloud-outbox.js');
const { CloudError } = await import('../js/cloud-client.js');
const { readAllStores } = await import('../js/data-transfer.js');

let net = { offline: false, lose: 0 };
let asked = 0;
const answers = new Map();

async function call(operation, body) {
  if (net.offline) throw new CloudError('OFFLINE');
  // A line that drops: sometimes before the server hears it, sometimes after.
  const luck = Math.random();
  if (luck < net.lose / 2) throw new CloudError('OFFLINE');
  const id = (asked += 1);
  parentPort.postMessage({ ask: id, operation, text: JSON.stringify(body ?? {}) });
  const answer = await new Promise((resolve) => answers.set(id, resolve));
  if (luck > 1 - net.lose / 2) throw new CloudError('OFFLINE');
  if (!answer.ok) throw new CloudError(answer.error.code);
  return answer;
}
cloud.setCloudClientForTesting(
  Object.fromEntries(['status', 'begin', 'push', 'commit', 'join', 'pull', 'dismiss', 'leave'].map((op) => [op, (body) => call(op, body)])),
);

const VARIANTS = [{ size: 'M', color: '' }, { size: 'L', color: '' }];
const nameOf = (name) => db.listProducts().then((all) => all.find((p) => p.name === name));

const actions = {
  net: (next) => { net = next; },
  start: () => cloud.startSaving({ account: 'o' }),
  open: () => cloud.openSharedShop({ account: 'o' }),
  sync: () => cloud.saveNow(),
  state: () => readCloudState(),
  data: () => readAllStores(),
  async product({ name, quantity }) {
    const p = await db.saveProduct({ name, price: 50, costPrice: 20, image: 'data:image/png;base64,AA', variants: VARIANTS.map((v) => ({ ...v, quantity })) });
    await db.createInitialStockBatches(p);
  },
  async sell({ name, size, qty }) {
    const p = await nameOf(name);
    const { letter } = await readCloudState();
    const sales = await db.listSales();
    return db.createSale({
      items: [{ productId: p.id, name, size, color: '', qty, price: 50, costPrice: 20 }],
      paymentMethod: 'cash', receiptLetter: letter,
      receiptSeq: db.lastReceiptSeq(sales, letter, new Date().toISOString().slice(0, 10)) + 1,
    });
  },
  async refund({ pick }) {
    const [sales, refunds] = await Promise.all([db.listSales(), db.listRefunds()]);
    const open = sales.filter((s) => !refunds.some((r) => r.originalSaleId === s.id));
    if (open.length) await db.refundSale(open[pick % open.length].id, { reason: 'x', idempotencyKey: undefined });
  },
  async edit({ pick, qty }) {
    const [sales, refunds] = await Promise.all([db.listSales(), db.listRefunds()]);
    const open = sales.filter((s) => !refunds.some((r) => r.originalSaleId === s.id));
    if (!open.length) return;
    const sale = open[pick % open.length];
    await db.updateSale(sale.id, { items: sale.items.map((it) => ({ ...it, qty })) });
  },
  async restock({ name, size, qty, unitCost }) {
    const p = await nameOf(name);
    await db.restockProduct({ productId: p.id, unitCost, lines: [{ size, color: '', qty }] });
  },
  async price({ name, price }) {
    const p = await nameOf(name);
    await db.saveProduct({ ...p, price });
  },
  async rename({ name, note }) {
    const p = await nameOf(name);
    await db.saveProduct({ ...p, category: note });
  },
  settings: (patch) => db.saveSettings(patch),
  note: (id) => cloud.dismissNote(id),
};

parentPort.on('message', async ({ answer, body, act, arg, id }) => {
  if (answer) {
    answers.get(answer)(body);
    answers.delete(answer);
    return;
  }
  try {
    parentPort.postMessage({ done: id, value: await actions[act](arg) });
  } catch (err) {
    parentPort.postMessage({ done: id, error: err.message });
  }
});
parentPort.postMessage({ ready: workerData });
