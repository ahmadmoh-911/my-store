/**
 * One shop's data, in one SQLite database (a Durable Object per account), shared
 * by all of that shop's devices.
 *
 * Records are stored as the JSON the app wrote, keyed by store and id. Pictures
 * never arrive here: the device strips them before sending.
 *
 * ── Generations ────────────────────────────────────────────────────────────
 * A full upload is written beside the live copy under a new generation number
 * and becomes the live copy only when its counts and totals equal the ones the
 * device computed. Until then the previous copy is untouched, so an upload that
 * dies half-way, or arrives wrong, costs nothing.
 *
 * ── Order ──────────────────────────────────────────────────────────────────
 * A push carries a number that only grows on its device, and a device repeats the
 * identical request until it is answered. A number already applied is answered
 * without applying it again, so "minus 1" can never become "minus 2".
 *
 * Every push that is applied gets the next revision, stamped on each row it
 * touched. A device asks for the rows after the last revision it has seen.
 *
 * ── When devices disagree ──────────────────────────────────────────────────
 * A sale that happened is never refused. Quantities arrive as movements and are
 * added up (js/shop-merge.js). If that goes below zero the shelf stays at zero
 * and the owner gets a note. Two edits of one invoice, or two refunds of one
 * piece, cannot both stand: the first stays, the second is undone, stock
 * included, and the owner gets a note.
 */

import { CLOUD_STORES, createSummary, sameSummary } from '../../js/shop-summary.js';
import { MERGED_STORES, patchRecord } from '../../js/shop-merge.js';
import { toMicro, microToAgorot, microToDecimal } from '../../js/money.js';

export const SHOP_SCHEMA = [
  'CREATE TABLE IF NOT EXISTS shop_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID',
  // body is the text null for a deleted record, so other devices hear of it.
  `CREATE TABLE IF NOT EXISTS shop_rows (
     gen INTEGER NOT NULL, store TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, rev INTEGER NOT NULL,
     PRIMARY KEY (gen, store, id)
   ) WITHOUT ROWID`,
  'CREATE INDEX IF NOT EXISTS idx_shop_rows_rev ON shop_rows (gen, rev)',
  // Invoices as they were before an edit: what a second, clashing edit started from.
  `CREATE TABLE IF NOT EXISTS shop_sale_history (
     id TEXT NOT NULL, rev INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (id, rev)
   ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS shop_devices (
     device TEXT PRIMARY KEY, letter TEXT NOT NULL, name TEXT NOT NULL,
     push_no INTEGER NOT NULL, push_rev INTEGER NOT NULL, seen_at INTEGER NOT NULL
   ) WITHOUT ROWID`,
  'CREATE TABLE IF NOT EXISTS shop_notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL)',
];

/** Free storage is shared by every shop, so one shop cannot take all of it. */
export const MAX_SHOP_BYTES = 200 * 1024 * 1024;
export const MAX_CHANGES = 2000;
export const MAX_DEVICES = 10;
/** SQLite in a Durable Object refuses a row above 2 MB. */
export const MAX_RECORD_CHARS = 1_000_000;
const PULL_PAGE_CHARS = 1_000_000;
/** `seen_at` is only a "last heard from" line; writing it every time is waste. */
const SEEN_EVERY_MS = 60_000;

export class ShopError extends Error {
  constructor(code, status) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

const invalid = () => new ShopError('INVALID_REQUEST', 400);
/** Version of the request format. An older app must update before it may write. */
export const PROTOCOL = 2;
const checkProtocol = (v) => {
  if (v !== PROTOCOL) throw new ShopError('UPDATE_APP', 409);
};
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const qty = (v) => Math.round(Number(v) || 0);
const variantKey = (it) => `${it.size || ''}|${it.color || ''}`;

function checkDevice(device) {
  if (typeof device !== 'string' || device.length < 8 || device.length > 100) throw invalid();
  return device;
}

function checkChange(change) {
  const { store, id, record, patch } = change || {};
  if (!CLOUD_STORES.includes(store) || typeof id !== 'string' || !id || id.length > 200) throw invalid();
  if (patch !== undefined) {
    if (!isObject(patch) || !MERGED_STORES.includes(store)) throw invalid();
    if (patch.set !== undefined && !isObject(patch.set)) throw invalid();
    if (patch.drop !== undefined && !Array.isArray(patch.drop)) throw invalid();
    if (patch.variants !== undefined && !(Array.isArray(patch.variants) && patch.variants.every(isObject))) throw invalid();
  } else if (record !== null && !isObject(record)) throw invalid();
  if (JSON.stringify(patch ?? record).length > MAX_RECORD_CHARS) throw new ShopError('RECORD_TOO_LARGE', 413);
  return change;
}

/** Pieces per product and size: { "id|size|colour": n }. */
function piecesOf(items, sign, into = new Map()) {
  for (const it of items || []) {
    const key = `${it.productId}|${variantKey(it)}`;
    into.set(key, (into.get(key) || 0) + sign * qty(it.qty));
  }
  return into;
}

/**
 * @param {object} deps
 * @param {{exec: (sql: string, ...args: unknown[]) => Iterable<object>}} deps.sql
 * @param {(fn: () => any) => any} deps.transaction  runs `fn` as one unit
 * @param {() => number} [deps.size]  bytes in use
 * @param {() => number} [deps.clock]
 * @param {(event: {rev: number, from: string}) => void} [deps.changed]  after a committed change
 */
export function createShopStore({ sql, transaction, size = () => 0, clock = Date.now, changed = () => {} }) {
  const all = (text, ...args) => [...sql.exec(text, ...args)];
  for (const statement of SHOP_SCHEMA) all(statement);

  const getMeta = (key) => {
    const row = all('SELECT value FROM shop_meta WHERE key = ?', key)[0];
    return row ? JSON.parse(row.value) : null;
  };
  const setMeta = (key, value) => all('INSERT OR REPLACE INTO shop_meta (key, value) VALUES (?, ?)', key, JSON.stringify(value));
  const dropGenerations = (keep) => all('DELETE FROM shop_rows WHERE gen <> ?', keep);
  const nextRev = () => {
    const rev = (getMeta('rev') || 0) + 1;
    setMeta('rev', rev);
    return rev;
  };

  /* ---- devices ---- */

  const getDevice = (device) => all('SELECT * FROM shop_devices WHERE device = ?', device)[0] || null;
  const listDevices = () =>
    all('SELECT device, letter, name, seen_at FROM shop_devices ORDER BY letter')
      .map((d) => ({ device: d.device, letter: d.letter, name: d.name, seenAt: Number(d.seen_at) }));

  /** Registers the device, or finds it, and gives it the letter its receipts carry. */
  function register(device, name) {
    const known = getDevice(device);
    const label = String(name || '').trim().slice(0, 40) || known?.name || 'جهاز';
    if (known) {
      all('UPDATE shop_devices SET name = ?, seen_at = ? WHERE device = ?', label, clock(), device);
      return { ...known, name: label };
    }
    const devices = listDevices();
    if (devices.length >= MAX_DEVICES) throw new ShopError('TOO_MANY_DEVICES', 409);
    // Letters are never handed out twice, or a new device would repeat the
    // receipt numbers of one that was removed.
    const used = getMeta('letters') || 0;
    if (used >= 26) throw new ShopError('TOO_MANY_DEVICES', 409);
    setMeta('letters', used + 1);
    const letter = String.fromCharCode(65 + used);
    all('INSERT INTO shop_devices (device, letter, name, push_no, push_rev, seen_at) VALUES (?, ?, ?, 0, 0, ?)', device, letter, label, clock());
    return { device, letter, name: label, push_no: 0, push_rev: 0, seen_at: clock() };
  }

  function member(device) {
    checkDevice(device);
    const known = getDevice(device);
    if (!known) throw new ShopError(getMeta('live') ? 'DEVICE_REMOVED' : 'REMOVED', 409);
    if (clock() - Number(known.seen_at) > SEEN_EVERY_MS) {
      all('UPDATE shop_devices SET seen_at = ? WHERE device = ?', clock(), device);
    }
    return known;
  }

  /* ---- notes for the owner ---- */

  const listNotes = () => all('SELECT id, body FROM shop_notes ORDER BY id').map((n) => ({ id: Number(n.id), ...JSON.parse(n.body) }));
  const addNote = (note) => all('INSERT INTO shop_notes (body) VALUES (?)', JSON.stringify({ at: clock(), ...note }));

  /* ---- reading ---- */

  function summarise(gen) {
    const summary = createSummary();
    for (const row of sql.exec("SELECT store, body FROM shop_rows WHERE gen = ? AND body <> 'null'", gen)) {
      summary.add(row.store, JSON.parse(row.body));
    }
    return summary.result();
  }

  function status() {
    const live = getMeta('live');
    if (!live) return { exists: false };
    const counts = Object.fromEntries(CLOUD_STORES.map((name) => [name, 0]));
    for (const row of sql.exec("SELECT store, COUNT(*) AS n FROM shop_rows WHERE gen = ? AND body <> 'null' GROUP BY store", live.gen)) {
      counts[row.store] = Number(row.n);
    }
    return { exists: true, savedAt: live.savedAt, counts, devices: listDevices() };
  }

  /** What every answer to a member carries besides its own result. */
  const shared = () => ({ devices: listDevices(), notes: listNotes() });

  /* ---- a whole copy ---- */

  /** Opens a new generation for a full upload. The live copy is not touched. */
  function begin({ v, device, name, replace, opened }) {
    checkProtocol(v);
    checkDevice(device);
    return transaction(() => {
      const live = getMeta('live');
      // `opened` is the copy this device was sending when it lost the answer to
      // its commit. Nobody else is on it, so sending it again replaces nothing.
      const ownRetry = live && live.gen === opened && listDevices().every((d) => d.device === device);
      if (live && replace !== true && !ownRetry) throw new ShopError('COPY_EXISTS', 409);
      dropGenerations(live ? live.gen : -1);
      const me = register(device, name);
      const gen = (getMeta('lastGen') || 0) + 1;
      setMeta('lastGen', gen);
      setMeta('open', { gen, device });
      return { gen, letter: me.letter, pushNo: Number(me.push_no) };
    });
  }

  /** Makes a finished upload the live copy, if it is exactly what was sent. */
  function commit({ device, gen, summary }) {
    member(device);
    const result = transaction(() => {
      const live = getMeta('live');
      if (live && live.gen === gen) return { committed: true, savedAt: live.savedAt, rev: getMeta('rev') || 0, ...shared() };
      const open = getMeta('open');
      if (!open || open.gen !== gen || open.device !== device) throw new ShopError('GEN_GONE', 409);
      const received = summarise(gen);
      if (!sameSummary(received, summary)) return { committed: false, received };
      const savedAt = clock();
      const rev = nextRev();
      setMeta('live', { gen, savedAt });
      all("DELETE FROM shop_meta WHERE key = 'open'");
      dropGenerations(gen);
      // History and notes belong to the copy that was just replaced.
      all('DELETE FROM shop_sale_history');
      all('DELETE FROM shop_notes');
      return { committed: true, savedAt, rev, ...shared() };
    });
    if (result.committed) changed({ rev: result.rev, from: device });
    return result;
  }

  /** Adds a device to the shop. Its data comes with `pull` from the start. */
  function join({ v, device, name }) {
    checkProtocol(v);
    checkDevice(device);
    return transaction(() => {
      const live = getMeta('live');
      if (!live) throw new ShopError('REMOVED', 409);
      const me = register(device, name);
      return { gen: live.gen, letter: me.letter, pushNo: Number(me.push_no), ...shared() };
    });
  }

  /* ---- changes ---- */

  /** The rows one push works on: read once, written once, all at one revision. */
  function openWork(gen, rev) {
    const rows = new Map();
    const lotsLoaded = new Set();
    const find = (store, id) => {
      const key = `${store}|${id}`;
      if (!rows.has(key)) {
        const row = all('SELECT body, rev FROM shop_rows WHERE gen = ? AND store = ? AND id = ?', gen, store, id)[0];
        rows.set(key, { store, id, record: row ? JSON.parse(row.body) : undefined, rev: row ? Number(row.rev) : null, dirty: false });
      }
      return rows.get(key);
    };
    return {
      find,
      write(store, id, record) {
        const row = find(store, id);
        row.record = record;
        row.dirty = true;
        return row;
      },
      /** Every lot of one size of one product, oldest first. */
      lots(productId, key) {
        const wanted = `${productId}|${key}`;
        if (!lotsLoaded.has(wanted)) {
          lotsLoaded.add(wanted);
          for (const row of all(
            `SELECT id FROM shop_rows WHERE gen = ? AND store = 'stockBatches' AND body <> 'null'
               AND json_extract(body, '$.productId') = ? AND json_extract(body, '$.variantKey') = ?`,
            gen, productId, key,
          )) find('stockBatches', row.id);
        }
        return [...rows.values()]
          .filter((r) => r.store === 'stockBatches' && r.record && r.record.productId === productId && r.record.variantKey === key)
          .sort((a, b) => String(a.record.createdAt || '').localeCompare(String(b.record.createdAt || '')) || a.id.localeCompare(b.id));
      },
      refundsOf(saleId) {
        for (const row of all(
          `SELECT id FROM shop_rows WHERE gen = ? AND store = 'refunds' AND body <> 'null' AND json_extract(body, '$.originalSaleId') = ?`,
          gen, saleId,
        )) find('refunds', row.id);
        return [...rows.values()].filter((r) => r.store === 'refunds' && r.record && r.record.originalSaleId === saleId);
      },
      dirty: () => [...rows.values()].filter((r) => r.dirty),
      save() {
        for (const row of rows.values()) {
          if (!row.dirty) continue;
          all(
            'INSERT OR REPLACE INTO shop_rows (gen, store, id, body, rev) VALUES (?, ?, ?, ?, ?)',
            gen, row.store, row.id, JSON.stringify(row.record ?? null), rev,
          );
        }
      },
    };
  }

  /** Moves pieces of one size on the shelf count. */
  function moveShelf(work, productId, key, by) {
    const row = work.find('products', productId);
    if (!row.record || !by) return;
    const variants = (row.record.variants || []).map((v) => ({ ...v }));
    const v = variants.find((x) => variantKey(x) === key);
    if (!v) return;
    v.quantity = qty(v.quantity) + by;
    work.write('products', productId, { ...row.record, variants });
  }

  /** Moves pieces of one lot, or takes them from the size's lots when it has none left. */
  function moveLot(work, id, by) {
    const row = work.find('stockBatches', id);
    if (row.record && by) work.write('stockBatches', id, { ...row.record, quantity: qty(row.record.quantity) + by });
  }
  function takeFromLots(work, productId, key, count) {
    let left = count;
    for (const lot of work.lots(productId, key)) {
      const n = Math.min(left, Math.max(0, qty(lot.record.quantity)));
      if (n > 0) moveLot(work, lot.id, -n);
      left -= n;
    }
    // Owed until the end of the push: a later change in it may bring pieces back.
    const [oldest] = work.lots(productId, key);
    if (left > 0 && oldest) moveLot(work, oldest.id, -left);
  }

  /**
   * Undoes the stock side of an invoice edit that is not accepted: the device had
   * moved the shelf from `was` to `asked`.
   */
  function undoEdit(work, was, asked) {
    for (const [key, n] of piecesOf(was.items, -1, piecesOf(asked.items, 1))) {
      const cut = key.indexOf('|');
      moveShelf(work, key.slice(0, cut), key.slice(cut + 1), n);
    }
    const lots = new Map();
    for (const c of asked.stockBatchesConsumed || []) lots.set(c.batchId, (lots.get(c.batchId) || 0) + qty(c.qty));
    for (const c of was.stockBatchesConsumed || []) lots.set(c.batchId, (lots.get(c.batchId) || 0) - qty(c.qty));
    for (const [id, n] of lots) moveLot(work, id, n);
  }

  const remember = (id, rev, record) =>
    all('INSERT OR REPLACE INTO shop_sale_history (id, rev, body) VALUES (?, ?, ?)', id, rev, JSON.stringify(record));

  /**
   * A refused edit is remembered under minus the revision that refused it: the
   * device may edit the invoice once more before it hears, and that second edit
   * moved stock from the refused version, not from the one that stands.
   *
   * @returns {boolean} false when the edit was refused and undone
   */
  function applySale(work, change, from, rev) {
    const row = work.find('sales', change.id);
    const { record } = change;
    if (!record || !row.record) {
      work.write('sales', change.id, record);
      return true;
    }
    const seen = change.baseRev ?? row.rev;
    const clash = seen !== row.rev || (work.refundsOf(change.id).length > 0 && !sameItems(row.record, record));
    if (!clash) {
      remember(change.id, row.rev, row.record);
      const back = piecesOf(record.items, -1, piecesOf(row.record.items, 1));
      work.write('sales', change.id, record);
      settleShortage(work, back);
      return true;
    }
    const old = all('SELECT body FROM shop_sale_history WHERE id = ? AND rev = ?', change.id, seen)[0];
    undoEdit(work, old ? JSON.parse(old.body) : row.record, record);
    remember(change.id, row.rev, row.record);
    remember(change.id, -rev, record);
    // Stamped again, so the device that asked gets the invoice that stands.
    work.write('sales', change.id, row.record);
    addNote({ kind: 'edit', saleId: change.id, receiptNo: row.record.receiptNo || '', total: row.record.total, asked: record.total, from: from.name });
    return false;
  }
  const sameItems = (a, b) => {
    const left = piecesOf(b.items, -1, piecesOf(a.items, 1));
    return [...left.values()].every((n) => n === 0);
  };

  function applyRefund(work, change, from) {
    const { record } = change;
    const row = work.find('refunds', change.id);
    if (!record || row.record) {
      work.write('refunds', change.id, record);
      return;
    }
    const sale = work.find('sales', record.originalSaleId);
    if (sale.record) {
      const sold = (sale.record.items || []).map((it) => qty(it.qty));
      for (const r of [...work.refundsOf(record.originalSaleId).map((x) => x.record), record]) {
        for (const it of r.items || []) sold[it.lineIndex ?? 0] -= qty(it.qty);
      }
      const edited = change.saleRev != null && change.saleRev !== sale.rev && !sale.dirty;
      if (edited || sold.some((n) => !(n >= 0))) {
        for (const [key, n] of piecesOf(record.items, 1)) {
          const cut = key.indexOf('|');
          moveShelf(work, key.slice(0, cut), key.slice(cut + 1), -n);
          takeFromLots(work, key.slice(0, cut), key.slice(cut + 1), n);
        }
        work.write('refunds', change.id, null);
        addNote({ kind: 'refund', saleId: record.originalSaleId, receiptNo: record.originalReceiptNo || '', total: record.totalRefunded, from: from.name });
        return;
      }
    }
    work.write('refunds', change.id, record);
    settleShortage(work, piecesOf(record.items, 1));
  }

  /**
   * A piece sold twice existed once. When one of those sales is refunded, or its
   * invoice lowered, the piece that "comes back" was never on the shelf, so it
   * only closes the note.
   */
  function settleShortage(work, back) {
    for (const note of listNotes()) {
      if (note.kind !== 'short') continue;
      const key = `${note.productId}|${note.variant}`;
      const n = Math.min(back.get(key) || 0, note.qty);
      if (n <= 0) continue;
      back.set(key, back.get(key) - n);
      moveShelf(work, note.productId, note.variant, -n);
      takeFromLots(work, note.productId, note.variant, n);
      if (n === note.qty) all('DELETE FROM shop_notes WHERE id = ?', note.id);
      else {
        const { id, ...body } = note;
        all('UPDATE shop_notes SET body = ? WHERE id = ?', JSON.stringify({ ...body, qty: note.qty - n }), id);
      }
    }
  }

  /** Two devices sold from one lot: the excess comes out of the next one, cost included. */
  function settleLots(work, saleIds) {
    for (const lot of work.dirty().filter((r) => r.store === 'stockBatches' && r.record && qty(r.record.quantity) < 0)) {
      let missing = -qty(lot.record.quantity);
      work.write('stockBatches', lot.id, { ...lot.record, quantity: 0 });
      for (const other of work.lots(lot.record.productId, lot.record.variantKey)) {
        const n = Math.min(missing, Math.max(0, qty(other.record.quantity)));
        if (n <= 0) continue;
        moveLot(work, other.id, -n);
        missing -= n;
        let toMove = n;
        for (const id of saleIds) toMove -= moveTake(work, id, lot.id, other, toMove);
      }
    }
  }

  /** Rewrites part of an invoice's cost from one lot to another. @returns {number} pieces moved */
  function moveTake(work, saleId, fromLot, toLot, most) {
    const row = work.find('sales', saleId);
    if (!row.record || most <= 0) return 0;
    const lines = new Set();
    const takes = [];
    let moved = 0;
    for (const c of row.record.stockBatchesConsumed || []) {
      const n = c.batchId === fromLot ? Math.min(qty(c.qty), most - moved) : 0;
      if (n > 0) {
        if (qty(c.qty) > n) takes.push({ ...c, qty: qty(c.qty) - n });
        takes.push({ ...c, batchId: toLot.id, qty: n, costPrice: toLot.record.costPrice });
        lines.add(c.lineIndex);
        moved += n;
      } else takes.push(c);
    }
    if (!moved) return 0;
    const items = row.record.items.map((it, i) => {
      if (!lines.has(i)) return it;
      const micro = takes.filter((c) => c.lineIndex === i).reduce((sum, c) => sum + toMicro(c.costPrice) * BigInt(qty(c.qty)), 0n);
      const costTotal = Number(microToAgorot(micro)) / 100;
      return { ...it, costTotal, costPrice: Number(microToDecimal(micro / BigInt(qty(it.qty) || 1))) };
    });
    const costTotal = Number(items.reduce((sum, it) => sum + toMicro(it.costTotal), 0n)) / 1000000;
    work.write('sales', saleId, { ...row.record, items, costTotal, stockBatchesConsumed: takes });
    return moved;
  }

  /** The shelf never shows less than zero; what was sold beyond it becomes a note. */
  function settleShelf(work, saleIds, from) {
    for (const row of work.dirty().filter((r) => r.store === 'products' && r.record)) {
      const short = (row.record.variants || []).filter((v) => qty(v.quantity) < 0);
      if (!short.length) continue;
      work.write('products', row.id, {
        ...row.record,
        variants: row.record.variants.map((v) => (qty(v.quantity) < 0 ? { ...v, quantity: 0 } : v)),
      });
      for (const v of short) {
        const key = variantKey(v);
        const receipts = saleIds
          .map((id) => work.find('sales', id).record)
          .filter((s) => s?.items?.some((it) => it.productId === row.id && variantKey(it) === key))
          .map((s) => s.receiptNo);
        addNote({
          kind: 'short', productId: row.id, variant: key, name: row.record.name, size: v.size || '', color: v.color || '',
          qty: -qty(v.quantity), receipts, from: from.name,
        });
      }
    }
  }

  function push({ v, device, gen, pushNo, changes }) {
    checkProtocol(v);
    const from = member(device);
    if (!Number.isSafeInteger(gen) || !Number.isSafeInteger(pushNo) || pushNo < 1) throw invalid();
    if (!Array.isArray(changes) || changes.length > MAX_CHANGES) throw invalid();
    changes.forEach(checkChange);

    const result = transaction(() => {
      const live = getMeta('live');
      const open = getMeta('open');
      const uploading = open && open.gen === gen && open.device === device;
      if (!uploading && !(live && live.gen === gen)) throw new ShopError(live || open ? 'GEN_GONE' : 'REMOVED', 409);
      if (pushNo <= Number(from.push_no)) return { applied: false, rev: Number(from.push_rev), refused: [] };
      if (size() > MAX_SHOP_BYTES) throw new ShopError('SHOP_FULL', 507);

      const rev = nextRev();
      const work = openWork(gen, rev);
      const refused = [];
      if (uploading) {
        for (const { store, id, record } of changes) work.write(store, id, record);
      } else {
        const of = (store) => changes.filter((c) => c.store === store);
        for (const c of changes) {
          if (c.store === 'sales' || c.store === 'refunds') continue;
          if (c.patch === undefined) work.write(c.store, c.id, c.record);
          else {
            const row = work.find(c.store, c.id);
            // A change to something another device deleted: it stays deleted.
            if (row.record) work.write(c.store, c.id, patchRecord(c.store, row.record, c.patch));
            else if (row.record === null) row.dirty = true;
          }
        }
        for (const c of of('sales')) if (!applySale(work, c, from, rev)) refused.push(c.id);
        for (const c of of('refunds')) applyRefund(work, c, from);
        const saleIds = of('sales').map((c) => c.id);
        settleLots(work, saleIds);
        settleShelf(work, saleIds, from);
        setMeta('live', { ...live, savedAt: clock() });
      }
      work.save();
      all('UPDATE shop_devices SET push_no = ?, push_rev = ?, seen_at = ? WHERE device = ?', pushNo, rev, clock(), device);
      return { applied: true, rev, refused, uploading: Boolean(uploading) };
    });
    if (result.applied && !result.uploading) changed({ rev: result.rev, from: device });
    return { applied: result.applied, rev: result.rev, refused: result.refused, savedAt: clock() };
  }

  /**
   * One page of what changed after `after`, oldest change first. From another
   * generation, or from nothing, it is the whole copy (`whole: true`).
   */
  function pull({ device, gen, after }) {
    member(device);
    const live = getMeta('live');
    if (!live) throw new ShopError('REMOVED', 409);
    const whole = gen !== live.gen || !after;
    const from = whole ? { rev: -1, store: '', id: '' } : after;
    if (!Number.isSafeInteger(from.rev)) throw invalid();
    const rows = [];
    let chars = 0;
    let last = { rev: from.rev, store: String(from.store ?? '\uffff'), id: String(from.id ?? '') };
    let more = false;
    for (const row of sql.exec(
      `SELECT store, id, body, rev FROM shop_rows WHERE gen = ? AND rev >= ? AND (rev, store, id) > (?, ?, ?)
       ORDER BY rev, store, id`,
      live.gen, from.rev, last.rev, last.store, last.id,
    )) {
      if (rows.length && chars + row.body.length > PULL_PAGE_CHARS) {
        more = true;
        break;
      }
      chars += row.body.length;
      rows.push({ store: row.store, id: row.id, rev: Number(row.rev), record: JSON.parse(row.body) });
      last = { rev: Number(row.rev), store: row.store, id: row.id };
    }
    return { gen: live.gen, whole, rows, next: last, more, savedAt: live.savedAt, ...shared() };
  }

  /* ---- the owner's choices ---- */

  /** Closes a note once the owner has dealt with it. */
  function dismiss({ device, note }) {
    member(device);
    if (!Number.isSafeInteger(note)) throw invalid();
    all('DELETE FROM shop_notes WHERE id = ?', note);
    changed({ rev: getMeta('rev') || 0, from: device });
    return shared();
  }

  /** Takes a device off the shop: it can no longer send or receive. */
  function leave({ device, other }) {
    member(device);
    all('DELETE FROM shop_devices WHERE device = ?', checkDevice(other || device));
    changed({ rev: getMeta('rev') || 0, from: device });
    return { devices: listDevices() };
  }

  /** Deletes the copy. `lastGen` stays, so an old device cannot reuse a number. */
  function remove() {
    const result = transaction(() => {
      dropGenerations(-1);
      all("DELETE FROM shop_meta WHERE key IN ('live', 'open')");
      all('DELETE FROM shop_devices');
      all('DELETE FROM shop_sale_history');
      all('DELETE FROM shop_notes');
      return { removed: true };
    });
    changed({ rev: 0, from: '' });
    return result;
  }

  return { status, begin, commit, join, push, pull, dismiss, leave, remove };
}

const OPERATIONS = ['status', 'begin', 'commit', 'join', 'push', 'pull', 'dismiss', 'leave', 'remove'];

/**
 * Runs one operation from its JSON text and answers with plain data, so it can
 * cross from the shop's object to the Worker without losing the error code.
 *
 * @returns {{status: number, body: object}}
 */
export function runShopOperation(store, operation, text) {
  try {
    if (!OPERATIONS.includes(operation)) throw invalid();
    let input;
    try {
      input = text ? JSON.parse(text) : {};
    } catch {
      throw invalid();
    }
    if (!isObject(input)) throw invalid();
    return { status: 200, body: { ok: true, ...store[operation](input) } };
  } catch (err) {
    if (err instanceof ShopError) return { status: err.status, body: { ok: false, error: { code: err.code } } };
    throw err;
  }
}
