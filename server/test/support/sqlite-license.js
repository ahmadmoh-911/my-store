/**
 * Test-only SQLite adapter for the licence repository.
 *
 * Phase 4 removed SQLite from the server runtime: production opens PostgreSQL
 * through src/pg-license-repository.js and nothing in src/ imports this file.
 * It exists solely so the unit test suite can run against an in-memory
 * `node:sqlite` database (`:memory:`), which is what every test does.
 *
 * The DDL below (`applyMigrations`) moved here from src/repository.js for the
 * same reason: it is SQLite schema syntax, and the runtime is PostgreSQL-only.
 */

import { DatabaseSync } from 'node:sqlite';
import { LICENSE_SCHEMA } from '../../src/sqlite-schema.js';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

import { createLicenseRepository } from '../../src/repository.js';

/**
 * Creates the licence schema on an already-open database handle.
 *
 * Moved out of src/repository.js in Phase 4: SQLite DDL has no place in a
 * PostgreSQL-only runtime, but the test suite still needs it.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {void}
 */
export function applyMigrations(db) {
  db.exec(LICENSE_SCHEMA);
}

/**
 * Opens a SQLite licence database.
 *
 * Foreign keys are enabled because `license_tokens` and `license_installs`
 * reference `licenses`; SQLite ignores those constraints by default, so
 * without this line they are decoration.
 *
 * @param {string} file absolute path, or ':memory:'
 * @param {{clock?: () => number}} [deps]
 * @returns {import('../../src/repository.js').LicenseRepository}
 */
export function openLicenseDatabase(file, deps = {}) {
  const clock = deps.clock || (() => Date.now());

  if (file !== ':memory:') {
    // Create the directory rather than failing on a fresh clone: the first run
    // should not require a mkdir the operator might forget.
    mkdirSync(dirname(file), { recursive: true });
  }

  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON');

  if (file !== ':memory:') {
    // WAL keeps a crash mid-transaction from corrupting the file and lets a
    // reader proceed during a write. synchronous=NORMAL is the usual pairing:
    // durable against process death, which is the failure that actually happens.
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec('PRAGMA busy_timeout = 5000');
  }

  applyMigrations(db);

  return createLicenseRepository(db, { clock });
}
