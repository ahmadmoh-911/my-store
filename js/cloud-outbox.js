/**
 * This device's side of the shared shop: what it still has to send, what it last
 * agreed on with the server, and how news from the other devices is taken in.
 *
 * Each function is one IndexedDB transaction, so selling and syncing can never
 * see each other half done. Nothing here touches the network (js/cloud-sync.js).
 */
import { openDB, STORES, CLOUD_SYNC_STORE, CLOUD_BASE_STORE } from './db.js';
import { stripMedia, MEDIA_FIELDS } from './backup.js';
import { MERGED_STORES, diffRecord, rebaseRecord } from './shop-merge.js';

const STATE_KEY = 'state';
const SENDING_KEY = 'sending';
const NAMES = Object.values(STORES);
/** Stock travels first and with the invoices that moved it. */
const SEND_ORDER = ['products', 'stockBatches', 'sales', 'refunds'];
const MAX_CHANGES = 2000;
const MAX_CHARS = 1_000_000;

const isMark = (row) => row.key.startsWith('m|');
const merged = (store) => MERGED_STORES.includes(store);
const baseKey = (store, id) => `${store}|${id}`;
const idOf = (store, record) => (store === STORES.settings ? record.key : record.id);

/**
 * @typedef {object} CloudState
 * @property {boolean} on
 * @property {'full'|'join'|'live'} phase
 *   'full': send the whole shop; 'join': fetch the whole shop; 'live': only changes
 * @property {string|null} account  the Google account this shop is saved under
 * @property {number|null} gen
 * @property {object|null} cursor   the last change received
 * @property {number} pushNo        only ever grows
 * @property {string|null} letter   this device's letter on receipts
 * @property {Array} devices        the shop's devices, as last heard
 * @property {Array} notes          what the owner has to look at
 * @property {boolean} replace      the owner agreed to replace an existing copy
 * @property {number|null} opened   the copy it was last sending, whether or not that finished
 * @property {number|null} savedAt
 * @property {string|null} stopped  why saving switched itself off
 */
const EMPTY = Object.freeze({
  key: STATE_KEY, on: false, phase: 'full', account: null, gen: null, cursor: null, pushNo: 0, letter: null,
  devices: [], notes: [], replace: false, opened: null, savedAt: null, stopped: null,
});

/** Runs `fn(objectStore, setResult)` in one transaction and resolves on commit. */
async function run(stores, mode, fn) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode);
    let result;
    let failure = null;
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(failure || t.error || new Error('transaction failed'));
    t.onabort = () => reject(failure || t.error || new Error('transaction aborted'));
    // An exception inside a request handler aborts, so nothing is half written.
    const guarded = (work) => {
      try {
        work();
      } catch (err) {
        failure = err;
        t.abort();
      }
    };
    const read = (req, then) => { req.onsuccess = () => guarded(() => then(req.result)); };
    guarded(() => fn((name) => t.objectStore(name), (value) => { result = value; }, read));
  });
}

/** @returns {Promise<CloudState & {pending: number, reset: boolean, wiped: boolean}>} */
export function readCloudState() {
  return run([CLOUD_SYNC_STORE], 'readonly', (store, done, read) => {
    read(store(CLOUD_SYNC_STORE).getAll(), (rows) => done({
      ...EMPTY,
      ...rows.find((r) => r.key === STATE_KEY),
      pending: rows.filter(isMark).length,
      reset: rows.some((r) => r.key === 'reset'),
      wiped: rows.some((r) => r.key === 'wiped'),
    }));
  });
}

/** @param {Partial<CloudState>} patch */
export function saveCloudState(patch) {
  return run([CLOUD_SYNC_STORE], 'readwrite', (store, done, read) => {
    const sync = store(CLOUD_SYNC_STORE);
    read(sync.get(STATE_KEY), (current) => sync.put({ ...EMPTY, ...current, ...patch, key: STATE_KEY }));
  });
}

/** Switches saving off because the device was emptied; the saved copy stays. */
export function settleWipe() {
  return run([CLOUD_SYNC_STORE], 'readwrite', (store, done, read) => {
    const sync = store(CLOUD_SYNC_STORE);
    sync.delete('wiped');
    sync.delete(SENDING_KEY);
    read(sync.get(STATE_KEY), (current) => {
      if (current?.on) sync.put({ ...current, on: false, phase: 'full', gen: null, stopped: 'WIPED' });
    });
  });
}

/* ------------------------------------------------------------------ *
 * The whole shop
 * ------------------------------------------------------------------ */

/**
 * The whole shop as one consistent picture, without images, and the marks it
 * settles. Marks go in the same transaction: whatever is written after this
 * moment leaves a new mark and is sent after the full copy. The phase is still
 * 'full' until that copy is live, so stopping in the middle starts it over.
 *
 * @returns {Promise<Array<{store: string, id: string, record: object}>>}
 */
export function takeSnapshot() {
  return run([...NAMES, CLOUD_SYNC_STORE, CLOUD_BASE_STORE], 'readwrite', (store, done, read) => {
    const all = [];
    done(all);
    for (const name of NAMES) {
      read(store(name).getAll(), (rows) => {
        for (const row of rows) all.push({ store: name, id: String(idOf(name, row)), record: stripMedia(row) });
      });
    }
    store(CLOUD_BASE_STORE).clear();
    const sync = store(CLOUD_SYNC_STORE);
    read(sync.getAll(), (rows) => {
      for (const row of rows) if (isMark(row) || row.key === 'reset' || row.key === SENDING_KEY) sync.delete(row.key);
      const state = { ...EMPTY, ...rows.find((r) => r.key === STATE_KEY) };
      sync.put({ ...state, phase: 'full', gen: null });
    });
  });
}

/** The full copy is live: it is what this device and the server agree on. */
export function adoptSnapshot(all, patch) {
  return run([CLOUD_SYNC_STORE, CLOUD_BASE_STORE], 'readwrite', (store, done, read) => {
    const bases = store(CLOUD_BASE_STORE);
    for (const { store: name, id, record } of all) {
      if (merged(name)) bases.put({ key: baseKey(name, id), record });
      else if (name === STORES.sales) bases.put({ key: baseKey(name, id), rev: null });
    }
    const sync = store(CLOUD_SYNC_STORE);
    read(sync.get(STATE_KEY), (state) => sync.put({ ...EMPTY, ...state, ...patch, phase: 'live', key: STATE_KEY }));
  });
}

/* ------------------------------------------------------------------ *
 * Sending
 * ------------------------------------------------------------------ */

/**
 * The next request to send, exactly as it will be sent.
 *
 * It is written down before it leaves. If the answer is lost, the same request
 * goes again under the same number and the server knows it has it already. Built
 * anew it could count a sold piece twice.
 *
 * @returns {Promise<{pushNo: number, gen: number, changes: object[]}|null>} null when all is sent
 */
export function takeBatch() {
  return run([...NAMES, CLOUD_SYNC_STORE, CLOUD_BASE_STORE], 'readwrite', (store, done, read) => {
    const sync = store(CLOUD_SYNC_STORE);
    done(null);
    read(sync.getAll(), (rows) => {
      const waiting = rows.find((r) => r.key === SENDING_KEY);
      if (waiting) {
        done(waiting);
        return;
      }
      const order = (m) => (SEND_ORDER.indexOf(m.store) + SEND_ORDER.length + 1) % (SEND_ORDER.length + 1);
      const marks = rows.filter(isMark).sort((a, b) => order(a) - order(b)).slice(0, MAX_CHANGES);
      if (!marks.length) return;
      const state = { ...EMPTY, ...rows.find((r) => r.key === STATE_KEY) };

      const found = marks.map(() => ({}));
      let left = marks.length * 3;
      const tick = () => { left -= 1; if (left === 0) build(); };
      marks.forEach((mark, i) => {
        read(store(mark.store).get(mark.id), (record) => {
          found[i].record = record ? stripMedia(record) : null;
          // A refund says which version of its invoice it was made against.
          const saleId = mark.store === STORES.refunds && record ? record.originalSaleId : null;
          if (saleId) read(store(CLOUD_BASE_STORE).get(baseKey(STORES.sales, saleId)), (b) => { found[i].saleRev = b?.rev ?? null; tick(); });
          else tick();
          tick();
        });
        read(store(CLOUD_BASE_STORE).get(baseKey(mark.store, mark.id)), (base) => { found[i].base = base; tick(); });
      });

      const build = () => {
        const changes = [];
        const settles = [];
        const agreed = [];
        let chars = 0;
        for (const [i, mark] of marks.entries()) {
          const { record, base, saleRev } = found[i];
          const id = String(mark.id);
          const change = { store: mark.store, id };
          if (merged(mark.store) && record && base?.record) {
            change.patch = diffRecord(mark.store, base.record, record);
            if (!change.patch) {
              sync.delete(mark.key);
              continue;
            }
          } else {
            change.record = record;
            if (mark.store === STORES.sales && base?.rev != null) change.baseRev = base.rev;
            if (saleRev != null) change.saleRev = saleRev;
          }
          const size = JSON.stringify(change).length;
          if (changes.length && chars + size > MAX_CHARS) break;
          chars += size;
          changes.push(change);
          settles.push({ key: mark.key, token: mark.token });
          if (merged(mark.store)) agreed.push({ key: baseKey(mark.store, id), record });
        }
        if (!changes.length) return;
        const pushNo = state.pushNo + 1;
        const sending = { key: SENDING_KEY, pushNo, gen: state.gen, changes, settles, agreed };
        sync.put({ ...state, pushNo });
        sync.put(sending);
        done(sending);
      };
    });
  });
}

/**
 * The server has the batch: what was sent is now the agreed state, and its marks
 * go, except where the record changed again meanwhile.
 */
export function settleBatch(batch, { rev, refused = [], savedAt }) {
  return run([CLOUD_SYNC_STORE, CLOUD_BASE_STORE], 'readwrite', (store, done, read) => {
    const sync = store(CLOUD_SYNC_STORE);
    const bases = store(CLOUD_BASE_STORE);
    sync.delete(SENDING_KEY);
    for (const { key, token } of batch.settles) {
      read(sync.get(key), (current) => { if (current && current.token === token) sync.delete(key); });
    }
    for (const { key, record } of batch.agreed) {
      if (record) bases.put({ key, record });
      else bases.delete(key);
    }
    for (const c of batch.changes) {
      if (c.store !== STORES.sales) continue;
      // Minus: this device holds an edit the server refused at `rev`.
      if (c.record) bases.put({ key: baseKey(STORES.sales, c.id), rev: refused.includes(c.id) ? -rev : rev });
      else bases.delete(baseKey(STORES.sales, c.id));
    }
    read(sync.get(STATE_KEY), (state) => sync.put({ ...EMPTY, ...state, savedAt }));
  });
}

/** Forgets an unanswered batch. Its marks are still there, so nothing is lost. */
export function dropBatch() {
  return run([CLOUD_SYNC_STORE], 'readwrite', (store) => { store(CLOUD_SYNC_STORE).delete(SENDING_KEY); });
}

/* ------------------------------------------------------------------ *
 * Receiving
 * ------------------------------------------------------------------ */

/** Pictures live on this device only, so an incoming record never carries them. */
function withLocalPictures(record, local) {
  if (!local) return record;
  const out = { ...record };
  for (const field of MEDIA_FIELDS) if (local[field] !== undefined) out[field] = local[field];
  return out;
}

/**
 * Takes in what the other devices did, on top of whatever this one has not sent.
 *
 * @param {object} news
 * @param {Array<{store: string, id: string, rev: number, record: object|null}>} news.rows
 * @param {boolean} news.whole    `rows` is the entire shop: what is not in it is gone
 * @param {boolean} [news.discard]  drop this device's own unsent changes and data
 * @param {Partial<CloudState>} news.state  saved in the same transaction
 * @returns {Promise<{taken: boolean, changed: number}>}  `taken: false` when a batch
 *   is still unanswered; its movements would be counted twice
 */
export function applyNews({ rows, whole, discard = false, state: patch }) {
  return run([...NAMES, CLOUD_SYNC_STORE, CLOUD_BASE_STORE], 'readwrite', (store, done, read) => {
    const sync = store(CLOUD_SYNC_STORE);
    const bases = store(CLOUD_BASE_STORE);
    const outcome = { taken: false, changed: 0 };
    done(outcome);

    read(sync.getAll(), (syncRows) => {
      if (!discard && syncRows.some((r) => r.key === SENDING_KEY)) return;
      outcome.taken = true;
      const marks = new Set();
      for (const row of syncRows) {
        if (!discard && isMark(row)) marks.add(row.key);
        if (discard && (isMark(row) || ['reset', 'wiped', SENDING_KEY].includes(row.key))) sync.delete(row.key);
      }
      const state = { ...EMPTY, ...syncRows.find((r) => r.key === STATE_KEY) };
      sync.put({ ...state, ...patch, key: STATE_KEY });
      if (discard) bases.clear();

      const put = (name, value) => { store(name).put(value); outcome.changed += 1; };
      const drop = (name, id) => {
        store(name).delete(id);
        bases.delete(baseKey(name, id));
        if (marks.has(`m|${name}|${id}`)) sync.delete(`m|${name}|${id}`);
        outcome.changed += 1;
      };

      const takeIn = ({ store: name, id, rev, record: server }, local, base) => {
        const key = baseKey(name, id);
        const pending = marks.has(`m|${name}|${id}`);
        if (server === null) {
          if (local || base) drop(name, id);
          return;
        }
        if (!merged(name)) {
          // Changed here too and not sent yet: the server decides when it arrives.
          if (pending && !(whole && !base)) return;
          if (!local || JSON.stringify(stripMedia(local)) !== JSON.stringify(server)) put(name, withLocalPictures(server, local));
          if (name === STORES.sales) bases.put({ key, rev });
          return;
        }
        if (!local && base && pending) {
          // Deleted here and not sent yet.
          bases.put({ key, record: server });
          return;
        }
        const next = rebaseRecord(name, { base: base?.record, local: local ? stripMedia(local) : null, server });
        bases.put({ key, record: next.base });
        if (!local || JSON.stringify(stripMedia(local)) !== JSON.stringify(next.record)) put(name, withLocalPictures(next.record, local));
      };

      if (!whole) {
        for (const row of rows) {
          read(store(row.store).get(row.id), (local) => {
            read(bases.get(baseKey(row.store, row.id)), (base) => takeIn(row, local, base));
          });
        }
        return;
      }

      read(bases.getAll(), (baseRows) => {
        const baseOf = new Map(baseRows.map((b) => [b.key, b]));
        for (const name of NAMES) {
          const incoming = new Map(rows.filter((r) => r.store === name && r.record).map((r) => [r.id, r]));
          read(store(name).getAll(), (locals) => {
            const mine = new Map(locals.map((r) => [String(idOf(name, r)), r]));
            for (const id of mine.keys()) {
              if (incoming.has(id)) continue;
              // Made here and never sent: it is news for the others, not a leftover.
              const isNew = marks.has(`m|${name}|${id}`) && !baseOf.has(baseKey(name, id));
              if (!isNew) drop(name, id);
            }
            for (const [id, row] of incoming) takeIn(row, mine.get(id), baseOf.get(baseKey(name, id)));
          });
        }
      });
    });
  });
}
