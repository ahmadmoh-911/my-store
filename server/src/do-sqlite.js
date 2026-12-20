/**
 * Storage adapters for running the backend inside a SQLite-backed Cloudflare
 * Durable Object (cloudflare/worker.js).
 *
 * The repositories (repository.js, auth-repository.js, drive-repository.js)
 * are written against a small synchronous handle — `prepare(sql)` returning
 * `{ run, get, all }`, plus `exec(sql)` — in SQLite's dialect with `$name`
 * parameters. A Durable Object's `ctx.storage.sql` is synchronous SQLite, so
 * this is a thin translation, not a rewrite:
 *
 *   - `$name` placeholders become `?`, filled in the order they appear;
 *   - `undefined` becomes `null` (the storage API rejects `undefined`), and
 *     booleans become 0/1;
 *   - `BEGIN` / `COMMIT` / `ROLLBACK` are no-ops. The storage API refuses them,
 *     and they are not needed: a Durable Object runs one request at a time,
 *     and every write made without an `await` in between is committed as one
 *     atomic unit. The repositories never await between begin and commit.
 *
 * `createDurablePgClient` serves activation-requests.js, which is written for
 * node-postgres (`query(text, [$1, $2…]) → { rows }`). SQLite understands
 * numbered `?NNN` parameters, so `$1` becomes `?1`.
 */

/** @param {unknown} value */
function bindable(value) {
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  return value;
}

/**
 * @param {string} text SQL with `$name` placeholders
 * @returns {{sql: string, keys: string[]}}
 */
export function translateNamed(text) {
  const keys = [];
  const sql = text.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (_m, name) => {
    keys.push(name);
    return '?';
  });
  return { sql, keys };
}

/** @param {string} text */
function headWord(text) {
  return text.replace(/^\s*(--[^\n]*\n\s*)*/, '').trim().split(/\s+/).slice(0, 2).join(' ').toUpperCase();
}

/**
 * Splits a multi-statement script (the schema) into single statements.
 * Line comments are dropped first so a `;` inside one cannot split a statement.
 *
 * @param {string} script
 * @returns {string[]}
 */
export function splitStatements(script) {
  return script
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * @param {{exec: (sql: string, ...bindings: unknown[]) => {toArray: () => object[], rowsWritten: number}}} sql
 *   a Durable Object's `ctx.storage.sql`
 */
export function createDurableDb(sql) {
  return {
    prepare(text) {
      const { sql: translated, keys } = translateNamed(text);
      const values = (params) => keys.map((k) => bindable(params ? params[k] : undefined));
      return {
        run(params) {
          const cursor = sql.exec(translated, ...values(params));
          // Drain so the statement runs to completion before reading the count.
          cursor.toArray();
          return { changes: cursor.rowsWritten };
        },
        get(params) {
          const rows = sql.exec(translated, ...values(params)).toArray();
          return rows[0] || null;
        },
        all(params) {
          return sql.exec(translated, ...values(params)).toArray();
        },
      };
    },
    exec(text) {
      const head = headWord(text);
      if (head.startsWith('BEGIN') || head.startsWith('COMMIT') || head.startsWith('ROLLBACK')) return;
      if (head.startsWith('PRAGMA')) return;
      for (const statement of splitStatements(text)) sql.exec(statement);
    },
    close() {},
  };
}

/**
 * node-postgres-shaped client over the same storage, for activation-requests.js.
 *
 * @param {Parameters<typeof createDurableDb>[0]} sql
 */
export function createDurablePgClient(sql) {
  return {
    async query(text, params = []) {
      const translated = text.replace(/\$(\d+)/g, '?$1');
      const rows = sql.exec(translated, ...params.map(bindable)).toArray();
      return { rows };
    },
  };
}

/**
 * Creates every table (idempotent: `CREATE … IF NOT EXISTS`).
 *
 * @param {Parameters<typeof createDurableDb>[0]} sql
 * @param {string[]} schemas
 */
export function applySchemas(sql, schemas) {
  for (const script of schemas) {
    for (const statement of splitStatements(script)) sql.exec(statement);
  }
}

/**
 * The OAuth state → PKCE verifier map (auth-service.js) on the object's own
 * SQLite, with the Map surface the service uses: get, set, delete, size and
 * iteration. In memory it was lost whenever the runtime restarted the object
 * between the two halves of a sign-in, which turned the callback into
 * "invalid or expired state".
 *
 * @param {Parameters<typeof createDurableDb>[0]} sql
 */
export function createDurablePkceStore(sql) {
  const rows = () => sql.exec('SELECT state, payload FROM oauth_pending').toArray();
  return {
    get(state) {
      const row = sql.exec('SELECT payload FROM oauth_pending WHERE state = ?', state).toArray()[0];
      return row ? JSON.parse(row.payload) : undefined;
    },
    set(state, entry) {
      sql.exec(
        'INSERT OR REPLACE INTO oauth_pending (state, payload, expires_at) VALUES (?, ?, ?)',
        state, JSON.stringify(entry), Number(entry.expiresAt) || 0,
      );
      return this;
    },
    delete(state) {
      const cursor = sql.exec('DELETE FROM oauth_pending WHERE state = ?', state);
      cursor.toArray();
      return cursor.rowsWritten > 0;
    },
    get size() {
      return Number(sql.exec('SELECT COUNT(*) AS n FROM oauth_pending').toArray()[0].n);
    },
    *[Symbol.iterator]() {
      for (const row of rows()) yield [row.state, JSON.parse(row.payload)];
    },
  };
}
