/**
 * One-off data move between deployments (Render/PostgreSQL → Cloudflare
 * Durable Object). Admin-only, behind the same guard as every /api/admin route.
 *
 * Export returns every table the backend owns except live sessions (people
 * simply sign in again). It includes the code hashes and the encrypted Drive
 * grants, because without them the existing codes and backups would stop
 * working after the move. Both are useless without STOREHUB_PEPPER, which is
 * never part of the export: the new deployment must be given the same pepper.
 *
 * Import refuses to run unless the target holds no licences, so it can only
 * ever seed an empty deployment, never overwrite a live one.
 */

/** Tables moved, parents before children. */
export const PORTABLE_TABLES = Object.freeze([
  'licenses',
  'license_tokens',
  'license_installs',
  'license_events',
  'auth_accounts',
  'drive_grants',
  'activation_requests',
]);

/** Largest import body accepted (the whole dataset is a few hundred kB). */
export const MAX_IMPORT_BYTES = 8 * 1024 * 1024;

/**
 * @param {{
 *   selectAll: (table: string) => object[] | Promise<object[]>,
 *   columnsOf?: (table: string) => string[],
 *   countLicenses?: () => number,
 *   insertRows?: (table: string, columns: string[], rows: object[]) => void,
 * }} store
 */
export function createDataPorter(store) {
  async function exportData() {
    const tables = {};
    for (const table of PORTABLE_TABLES) {
      try {
        tables[table] = await store.selectAll(table);
      } catch {
        tables[table] = []; // a table this deployment never created
      }
    }
    return { format: 'storehub-export-v1', exportedAt: Date.now(), tables };
  }

  function importData(payload) {
    if (!store.insertRows) throw new Error('import is not supported by this deployment');
    if (!payload || payload.format !== 'storehub-export-v1' || typeof payload.tables !== 'object') {
      throw new Error('not a storehub-export-v1 document');
    }
    // A deployment that already has licences is refused, unless every one of
    // them is in this payload: that is the same export being run again to
    // finish an interrupted import, and rows already copied are skipped.
    const incoming = new Set(
      (Array.isArray(payload.tables.licenses) ? payload.tables.licenses : []).map((l) => l && l.id),
    );
    const existing = store.licenseIds ? store.licenseIds() : [];
    if (existing.length === 0 && store.countLicenses() > 0) {
      throw new Error('this deployment already has licences; import only seeds an empty one');
    }
    if (existing.some((id) => !incoming.has(id))) {
      throw new Error('this deployment already has licences; import only seeds an empty one');
    }
    const run = () => {
      const counts = {};
      for (const table of PORTABLE_TABLES) {
        const rows = Array.isArray(payload.tables[table]) ? payload.tables[table] : [];
        // Only columns the target table really has: the column list comes from
        // the database, never from the payload, so a key in the payload cannot
        // become SQL.
        const columns = store.columnsOf(table);
        store.insertRows(table, columns, rows);
        counts[table] = rows.length;
      }
      return counts;
    };
    return { imported: store.transaction ? store.transaction(run) : run() };
  }

  return { exportData, importData };
}

/**
 * The Durable Object side (do-sqlite.js storage).
 *
 * @param {{exec: Function}} sql a Durable Object's `ctx.storage.sql`
 * @param {((fn: Function) => any) | null} [transaction] `ctx.storage.transactionSync`, bound
 */
export function createDurableDataPorter(sql, transaction = null) {
  return createDataPorter({
    // All or nothing: a row that fails leaves no half-copied tables behind.
    transaction,
    licenseIds: () => sql.exec('SELECT id FROM licenses').toArray().map((r) => r.id),
    selectAll: (table) => sql.exec(`SELECT * FROM ${table}`).toArray(),
    columnsOf: (table) => sql.exec(`PRAGMA table_info(${table})`).toArray().map((c) => c.name),
    countLicenses: () => Number(sql.exec('SELECT COUNT(*) AS n FROM licenses').toArray()[0].n),
    insertRows(table, columns, rows) {
      const placeholders = columns.map(() => '?').join(', ');
      // OR IGNORE: a row already here (same key) is kept, so a re-run resumes.
      const text = `INSERT OR IGNORE INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`;
      for (const row of rows) {
        sql.exec(text, ...columns.map((c) => (row[c] === undefined ? null : row[c])));
      }
    },
  });
}
