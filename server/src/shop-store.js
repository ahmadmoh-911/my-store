/**
 * One shop's data, in one SQLite database (a Durable Object per account).
 *
 * Records are stored whole, as the JSON the app wrote, keyed by store and id.
 * Pictures never arrive here: the device strips them before sending.
 *
 * ── Generations ────────────────────────────────────────────────────────────
 * A full upload is written beside the live copy under a new generation number
 * and becomes the live copy only when its counts and totals equal the ones the
 * device computed. Until then the previous copy is untouched, so an upload that
 * dies half-way, or arrives wrong, costs nothing.
 *
 * ── Order ──────────────────────────────────────────────────────────────────
 * Every push carries a number that only grows on the device. A push that is not
 * newer than the last one applied is ignored and says so, which makes a retry
 * harmless and stops a delayed request from putting old data over new.
 *
 * ── One device ─────────────────────────────────────────────────────────────
 * One device writes. Another one may read the copy, and may take over by
 * uploading its own full copy, after which the first is told OTHER_DEVICE.
 */

import { CLOUD_STORES, createSummary, sameSummary } from '../../js/shop-summary.js';

export const SHOP_SCHEMA = [
  'CREATE TABLE IF NOT EXISTS shop_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID',
  `CREATE TABLE IF NOT EXISTS shop_rows (
     gen INTEGER NOT NULL, store TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL,
     PRIMARY KEY (gen, store, id)
   ) WITHOUT ROWID`,
];

/** Free storage is shared by every shop, so one shop cannot take all of it. */
export const MAX_SHOP_BYTES = 200 * 1024 * 1024;
export const MAX_CHANGES = 2000;
/** SQLite in a Durable Object refuses a row above 2 MB. */
export const MAX_RECORD_CHARS = 1_000_000;
const PULL_PAGE_CHARS = 1_000_000;

export class ShopError extends Error {
  constructor(code, status) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

const invalid = () => new ShopError('INVALID_REQUEST', 400);

function checkDevice(device) {
  if (typeof device !== 'string' || device.length < 8 || device.length > 100) throw invalid();
  return device;
}

/**
 * @param {object} deps
 * @param {{exec: (sql: string, ...args: unknown[]) => Iterable<object>}} deps.sql
 * @param {(fn: () => any) => any} deps.transaction  runs `fn` as one unit
 * @param {() => number} [deps.size]  bytes in use
 * @param {() => number} [deps.clock]
 */
export function createShopStore({ sql, transaction, size = () => 0, clock = Date.now }) {
  for (const statement of SHOP_SCHEMA) sql.exec(statement);

  const getMeta = (key) => {
    const row = [...sql.exec('SELECT value FROM shop_meta WHERE key = ?', key)][0];
    return row ? JSON.parse(row.value) : null;
  };
  const setMeta = (key, value) => {
    [...sql.exec('INSERT OR REPLACE INTO shop_meta (key, value) VALUES (?, ?)', key, JSON.stringify(value))];
  };
  const dropGenerations = (keep) => {
    [...sql.exec('DELETE FROM shop_rows WHERE gen <> ?', keep)];
  };

  function summarise(gen) {
    const summary = createSummary();
    for (const row of sql.exec('SELECT store, body FROM shop_rows WHERE gen = ?', gen)) {
      summary.add(row.store, JSON.parse(row.body));
    }
    return summary.result();
  }

  function status() {
    const live = getMeta('live');
    if (!live) return { exists: false };
    const counts = Object.fromEntries(CLOUD_STORES.map((name) => [name, 0]));
    for (const row of sql.exec('SELECT store, COUNT(*) AS n FROM shop_rows WHERE gen = ? GROUP BY store', live.gen)) {
      counts[row.store] = Number(row.n);
    }
    return { exists: true, device: live.device, savedAt: live.savedAt, counts };
  }

  /** Opens a new generation for a full upload. The live copy is not touched. */
  function begin({ device, replace }) {
    checkDevice(device);
    return transaction(() => {
      const live = getMeta('live');
      if (live && live.device !== device && replace !== true) throw new ShopError('OTHER_DEVICE', 409);
      dropGenerations(live ? live.gen : -1);
      const gen = (getMeta('lastGen') || 0) + 1;
      setMeta('lastGen', gen);
      setMeta('open', { gen, device, pushNo: 0 });
      return { gen };
    });
  }

  function target(device, gen) {
    const open = getMeta('open');
    if (open && open.gen === gen && open.device === device) return { key: 'open', slot: open };
    const live = getMeta('live');
    if (live && live.gen === gen && live.device === device) return { key: 'live', slot: live };
    if (live && live.device !== device) throw new ShopError('OTHER_DEVICE', 409);
    // Nothing live and nothing open: the owner deleted the copy.
    if (!live && !open) throw new ShopError('REMOVED', 409);
    throw new ShopError('GEN_GONE', 409);
  }

  /** Writes a batch of changes, all or nothing. `record: null` is a deletion. */
  function push({ device, gen, pushNo, changes }) {
    checkDevice(device);
    if (!Number.isSafeInteger(gen) || !Number.isSafeInteger(pushNo) || pushNo < 1) throw invalid();
    if (!Array.isArray(changes) || changes.length > MAX_CHANGES) throw invalid();
    const rows = changes.map((change) => {
      const { store, id, record } = change || {};
      if (!CLOUD_STORES.includes(store) || typeof id !== 'string' || !id || id.length > 200) throw invalid();
      if (record === null) return { store, id, body: null };
      if (typeof record !== 'object' || Array.isArray(record)) throw invalid();
      const body = JSON.stringify(record);
      if (body.length > MAX_RECORD_CHARS) throw new ShopError('RECORD_TOO_LARGE', 413);
      return { store, id, body };
    });

    return transaction(() => {
      const { key, slot } = target(device, gen);
      if (pushNo <= slot.pushNo) return { applied: false, savedAt: slot.savedAt ?? null };
      if (size() > MAX_SHOP_BYTES) throw new ShopError('SHOP_FULL', 507);
      for (const { store, id, body } of rows) {
        if (body === null) {
          [...sql.exec('DELETE FROM shop_rows WHERE gen = ? AND store = ? AND id = ?', gen, store, id)];
        } else {
          [...sql.exec('INSERT OR REPLACE INTO shop_rows (gen, store, id, body) VALUES (?, ?, ?, ?)', gen, store, id, body)];
        }
      }
      const savedAt = clock();
      setMeta(key, { ...slot, pushNo, savedAt });
      return { applied: true, savedAt };
    });
  }

  /** Makes a finished upload the live copy, if it is exactly what was sent. */
  function commit({ device, gen, summary }) {
    checkDevice(device);
    return transaction(() => {
      const { key, slot } = target(device, gen);
      if (key === 'live') return { committed: true, savedAt: slot.savedAt };
      const received = summarise(gen);
      if (!sameSummary(received, summary)) return { committed: false, received };
      const savedAt = clock();
      setMeta('live', { ...slot, savedAt });
      [...sql.exec("DELETE FROM shop_meta WHERE key = 'open'")];
      dropGenerations(gen);
      return { committed: true, savedAt };
    });
  }

  /**
   * One page of the live copy, in key order. `version` changes whenever the copy
   * does, so a reader that sees two versions knows its pages do not belong
   * together and starts again.
   */
  function pull({ after }) {
    const live = getMeta('live');
    if (!live) throw new ShopError('REMOVED', 409);
    const from = after ? [String(after.store), String(after.id)] : ['', ''];
    const rows = [];
    let chars = 0;
    let more = false;
    for (const row of sql.exec(
      'SELECT store, id, body FROM shop_rows WHERE gen = ? AND (store, id) > (?, ?) ORDER BY store, id',
      live.gen, ...from,
    )) {
      if (rows.length && chars + row.body.length > PULL_PAGE_CHARS) {
        more = true;
        break;
      }
      chars += row.body.length;
      rows.push({ store: row.store, id: row.id, record: JSON.parse(row.body) });
    }
    const last = rows[rows.length - 1];
    return {
      version: `${live.gen}.${live.pushNo}`,
      savedAt: live.savedAt,
      rows,
      next: more ? { store: last.store, id: last.id } : null,
      summary: after ? undefined : summarise(live.gen),
    };
  }

  /** Deletes the copy. `lastGen` stays, so an old device cannot reuse a number. */
  function remove() {
    return transaction(() => {
      dropGenerations(-1);
      [...sql.exec("DELETE FROM shop_meta WHERE key IN ('live', 'open')")];
      return { removed: true };
    });
  }

  return { status, begin, push, commit, pull, remove };
}

const OPERATIONS = ['status', 'begin', 'push', 'commit', 'pull', 'remove'];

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
    if (input === null || typeof input !== 'object' || Array.isArray(input)) throw invalid();
    return { status: 200, body: { ok: true, ...store[operation](input) } };
  } catch (err) {
    if (err instanceof ShopError) return { status: err.status, body: { ok: false, error: { code: err.code } } };
    throw err;
  }
}
