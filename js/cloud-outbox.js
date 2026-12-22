/**
 * What this device still has to save to the owner's account.
 *
 * Reads and settles the marks js/db.js leaves beside every write, and keeps the
 * one record that says where saving stands. Each function is one IndexedDB
 * transaction; nothing here touches the network (see js/cloud-sync.js).
 */
import { openDB, STORES, CLOUD_SYNC_STORE } from './db.js';
import { stripMedia } from './backup.js';

const STATE_KEY = 'state';
const isMark = (row) => row.key.startsWith('m|');

/**
 * @typedef {object} CloudState
 * @property {boolean} on
 * @property {'full'|'live'} phase  'full': a whole new copy has to be sent
 * @property {string|null} account  the Google account this shop is saved under
 * @property {number|null} gen
 * @property {number} pushNo        only ever grows
 * @property {boolean} replace      the owner agreed to replace an existing copy
 * @property {number|null} savedAt
 * @property {string|null} stopped  why saving switched itself off
 */
const EMPTY = Object.freeze({
  key: STATE_KEY, on: false, phase: 'full', account: null, gen: null, pushNo: 0, replace: false, savedAt: null, stopped: null,
});

/** Runs `fn(objectStore, setResult)` in one transaction and resolves on commit. */
async function run(stores, mode, fn) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode);
    let result;
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error || new Error('transaction failed'));
    t.onabort = () => reject(t.error || new Error('transaction aborted'));
    fn((name) => t.objectStore(name), (value) => { result = value; });
  });
}

const read = (req, then) => { req.onsuccess = () => then(req.result); };

/** @returns {Promise<CloudState & {pending: number, reset: boolean, wiped: boolean}>} */
export function readCloudState() {
  return run([CLOUD_SYNC_STORE], 'readonly', (store, done) => {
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
  return run([CLOUD_SYNC_STORE], 'readwrite', (store) => {
    const sync = store(CLOUD_SYNC_STORE);
    read(sync.get(STATE_KEY), (current) => sync.put({ ...EMPTY, ...current, ...patch, key: STATE_KEY }));
  });
}

/** Switches saving off because the device was emptied; the saved copy stays. */
export function settleWipe() {
  return run([CLOUD_SYNC_STORE], 'readwrite', (store) => {
    const sync = store(CLOUD_SYNC_STORE);
    sync.delete('wiped');
    read(sync.get(STATE_KEY), (current) => {
      if (current?.on) sync.put({ ...current, on: false, phase: 'full', gen: null, stopped: 'WIPED' });
    });
  });
}

/**
 * The whole shop as one consistent picture, without images, and the marks it
 * settles. Marks go in the same transaction: whatever is written after this
 * moment leaves a new mark and is sent after the full copy. The phase is still
 * 'full' until that copy is live, so stopping in the middle starts it over.
 *
 * @returns {Promise<Array<{store: string, id: string, record: object}>>}
 */
export function takeSnapshot() {
  const names = Object.values(STORES);
  return run([...names, CLOUD_SYNC_STORE], 'readwrite', (store, done) => {
    const all = [];
    done(all);
    for (const name of names) {
      read(store(name).getAll(), (rows) => {
        for (const row of rows) {
          all.push({ store: name, id: String(name === STORES.settings ? row.key : row.id), record: stripMedia(row) });
        }
      });
    }
    const sync = store(CLOUD_SYNC_STORE);
    read(sync.getAll(), (rows) => {
      for (const row of rows) if (isMark(row) || row.key === 'reset') sync.delete(row.key);
      const state = { ...EMPTY, ...rows.find((r) => r.key === STATE_KEY) };
      sync.put({ ...state, phase: 'full', gen: null });
    });
  });
}

/**
 * The next changed records, and the push number they go under.
 *
 * The number and the records are read in one transaction, so a higher number
 * always carries data at least as new. The marks stay until `settleBatch`.
 *
 * @param {number} limit
 * @returns {Promise<{pushNo: number, marks: object[], changes: object[]}|null>} null when all is saved
 */
export function takeBatch(limit) {
  return run([...Object.values(STORES), CLOUD_SYNC_STORE], 'readwrite', (store, done) => {
    const sync = store(CLOUD_SYNC_STORE);
    done(null);
    read(sync.getAll(), (rows) => {
      const marks = rows.filter(isMark).slice(0, limit);
      if (!marks.length) return;
      const state = { ...EMPTY, ...rows.find((r) => r.key === STATE_KEY) };
      const pushNo = state.pushNo + 1;
      sync.put({ ...state, pushNo });
      const changes = [];
      done({ pushNo, marks, changes });
      marks.forEach((mark, i) => {
        read(store(mark.store).get(mark.id), (record) => {
          changes[i] = { store: mark.store, id: String(mark.id), record: record === undefined || record === null ? null : stripMedia(record) };
        });
      });
    });
  });
}

/** Clears the marks that were saved, except where the record changed meanwhile. */
export function settleBatch(marks, savedAt) {
  return run([CLOUD_SYNC_STORE], 'readwrite', (store) => {
    const sync = store(CLOUD_SYNC_STORE);
    for (const mark of marks) {
      read(sync.get(mark.key), (current) => {
        if (current && current.token === mark.token) sync.delete(mark.key);
      });
    }
    read(sync.get(STATE_KEY), (state) => sync.put({ ...EMPTY, ...state, savedAt }));
  });
}
