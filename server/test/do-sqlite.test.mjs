/**
 * The Durable Object storage adapter (src/do-sqlite.js), run against
 * node:sqlite wrapped to look like a Durable Object's `ctx.storage.sql`:
 * `exec(sql, ...bindings)` returning a cursor with `toArray()` and
 * `rowsWritten`. The real runtime is exercised by `wrangler dev`; this keeps
 * the translation rules under the normal test run.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { createDurableDb, createDurablePgClient, applySchemas, translateNamed, splitStatements } from '../src/do-sqlite.js';
import { ALL_SCHEMAS } from '../src/sqlite-schema.js';
import { createLicenseRepository } from '../src/repository.js';
import { createActivationRequestService } from '../src/activation-requests.js';

function fakeStorageSql() {
  const db = new DatabaseSync(':memory:');
  return {
    exec(sql, ...bindings) {
      if (/^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT)/i.test(sql)) {
        throw new Error('Durable Objects refuse transaction statements');
      }
      for (const b of bindings) {
        if (b === undefined) throw new TypeError('undefined is not bindable');
      }
      const stmt = db.prepare(sql);
      if (stmt.columns().length > 0) {
        const rows = stmt.all(...bindings);
        return { toArray: () => rows, rowsWritten: 0 };
      }
      const info = stmt.run(...bindings);
      return { toArray: () => [], rowsWritten: Number(info.changes) };
    },
  };
}

test('DO: $name placeholders become ? in order, repeats included', () => {
  const { sql, keys } = translateNamed('UPDATE t SET a = $a, b = $b WHERE id = $id AND a <> $a');
  assert.equal(sql, 'UPDATE t SET a = ?, b = ? WHERE id = ? AND a <> ?');
  assert.deepEqual(keys, ['a', 'b', 'id', 'a']);
});

test('DO: schema scripts split into statements, comments with ; ignored', () => {
  const parts = splitStatements('-- a; b\nCREATE TABLE x (a INT);\nCREATE INDEX i ON x(a);');
  assert.equal(parts.length, 2);
});

test('DO: the licence repository works unchanged, including its BEGIN/COMMIT', () => {
  const sql = fakeStorageSql();
  applySchemas(sql, ALL_SCHEMAS);
  const repo = createLicenseRepository(createDurableDb(sql), { clock: () => 1000 });
  const { record } = repo.insert({
    id: 'l1', codeLookup: 'look', codeSalt: 'salt', codeHash: 'hash', status: 'active', note: undefined,
  });
  assert.equal(record.id, 'l1');
  assert.equal(repo.findByCodeLookup('look').id, 'l1');
});

test('DO: activation requests run on the node-postgres-shaped client', async () => {
  const sql = fakeStorageSql();
  applySchemas(sql, ALL_SCHEMAS);
  const service = createActivationRequestService({ pgClient: createDurablePgClient(sql), clock: () => 5, log: () => {} });
  await service.submitRequest({ id: 'r1', type: 'activation', storeName: 'S', requesterName: 'R', description: 'D' });
  const list = await service.listRequests();
  assert.equal(list.total, 1);
  const updated = await service.updateRequest('r1', { status: 'completed', resolvedBy: 'admin' });
  assert.equal(updated.status, 'completed');
  assert.deepEqual(await service.countsByStatus(), { new: 0, in_progress: 0, completed: 1, rejected: 0 });
});

test('DO: export from one store imports into an empty one, and only an empty one', async () => {
  const { createDurableDataPorter } = await import('../src/data-porter.js');
  const source = fakeStorageSql();
  applySchemas(source, ALL_SCHEMAS);
  const repo = createLicenseRepository(createDurableDb(source), { clock: () => 1000 });
  repo.insert({ id: 'l1', codeLookup: 'look', codeSalt: 'salt', codeHash: 'hash', status: 'active' });
  const exported = await createDurableDataPorter(source).exportData();
  // PostgreSQL sends BIGINT as strings; the import must accept that shape.
  exported.tables.licenses[0].created_at = String(exported.tables.licenses[0].created_at);
  exported.tables.licenses[0].evil_column = 'x';

  const target = fakeStorageSql();
  applySchemas(target, ALL_SCHEMAS);
  const porter = createDurableDataPorter(target);
  const { imported } = porter.importData(JSON.parse(JSON.stringify(exported)));
  assert.equal(imported.licenses, 1);
  const moved = createLicenseRepository(createDurableDb(target), { clock: () => 1 }).findByCodeLookup('look', { includeSecrets: true });
  assert.equal(moved.codeHash, 'hash');
  assert.equal(moved.createdAt, 1000);
  // The same export again finishes an interrupted import: rows already there
  // (here every licence, plus an admin account created by signing in first)
  // are kept, nothing is duplicated.
  target.exec("INSERT INTO auth_accounts (google_sub, email, created_at, last_login_at) VALUES ('sub1', 'a@b', 1, 1)");
  exported.tables.auth_accounts = [{ google_sub: 'sub1', email: 'a@b', created_at: 1, last_login_at: 1 }];
  porter.importData(JSON.parse(JSON.stringify(exported)));
  assert.equal(target.exec('SELECT COUNT(*) AS n FROM licenses').toArray()[0].n, 1);
  assert.equal(target.exec('SELECT COUNT(*) AS n FROM auth_accounts').toArray()[0].n, 1);
  // An export that does not cover the licences already here is refused.
  exported.tables.licenses = [];
  assert.throws(() => porter.importData(exported), /already has licences/);
});

test('DO: sign-in state survives a restart (new store over the same storage)', async () => {
  const { createDurablePkceStore } = await import('../src/do-sqlite.js');
  const sql = fakeStorageSql();
  applySchemas(sql, ALL_SCHEMAS);
  createDurablePkceStore(sql).set('st', { verifier: 'v', expiresAt: 99, intent: 'admin' });
  const after = createDurablePkceStore(sql); // what a restarted object builds
  assert.equal(after.size, 1);
  assert.deepEqual(after.get('st'), { verifier: 'v', expiresAt: 99, intent: 'admin' });
  assert.deepEqual([...after].map(([k]) => k), ['st']);
  assert.equal(after.delete('st'), true);
  assert.equal(after.get('st'), undefined);
});
