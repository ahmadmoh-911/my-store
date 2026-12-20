/**
 * SQLite schema for every table the backend uses.
 *
 * One definition, used by two runtimes: the unit suite (node:sqlite, in
 * test/support/) and the Cloudflare deployment, where the data lives in a
 * SQLite-backed Durable Object (see ./do-sqlite.js). The repositories are
 * written in SQLite's dialect, so this is the schema they were written against.
 *
 * Plain strings only: no imports, so the Worker bundle can load this file
 * without node:sqlite.
 */

/** Licences, their bearer tokens, installs and the event trail. */
export const LICENSE_SCHEMA = `
    -- One licence. One row. No store data, ever.
    CREATE TABLE IF NOT EXISTS licenses (
      id                TEXT PRIMARY KEY,
      code_lookup       TEXT NOT NULL UNIQUE,
      code_salt         TEXT NOT NULL,
      code_hash         TEXT NOT NULL,
      status            TEXT NOT NULL DEFAULT 'active',
      created_at        INTEGER NOT NULL,
      activated_at      INTEGER,
      expires_at        INTEGER,
      linked_account_id TEXT,
      last_verified_at  INTEGER,
      note              TEXT
    );

    -- Opaque bearer sessions, so /verify never needs the licence code again.
    CREATE TABLE IF NOT EXISTS license_tokens (
      token_lookup TEXT PRIMARY KEY,
      license_id   TEXT NOT NULL REFERENCES licenses(id),
      created_at   INTEGER NOT NULL,
      last_used_at INTEGER,
      revoked_at   INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_tokens_license ON license_tokens(license_id);

    -- Install metadata per licence. No hard device limit is enforced (that was
    -- a deliberate product decision); this table is for visibility only.
    CREATE TABLE IF NOT EXISTS license_installs (
      license_id       TEXT NOT NULL REFERENCES licenses(id),
      install_id       TEXT NOT NULL,
      platform         TEXT,
      app_version      TEXT,
      first_seen_at    INTEGER NOT NULL,
      last_seen_at     INTEGER NOT NULL,
      last_verified_at INTEGER,
      PRIMARY KEY (license_id, install_id)
    );
    CREATE INDEX IF NOT EXISTS idx_installs_license ON license_installs(license_id);

    -- Append-only trail of licence state changes. Metadata only.
    CREATE TABLE IF NOT EXISTS license_events (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      license_id TEXT,
      event      TEXT NOT NULL,
      at         INTEGER NOT NULL,
      install_id TEXT,
      detail     TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_events_license ON license_events(license_id, at);
  `;

/** Google accounts and their sessions. */
export const AUTH_SCHEMA = `
    -- One row per Google account. The primary key is google_sub so the same
    -- Google user always resolves to the same Store Hub account.
    CREATE TABLE IF NOT EXISTS auth_accounts (
      google_sub     TEXT PRIMARY KEY,
      email          TEXT NOT NULL,
      display_name   TEXT,
      avatar_url     TEXT,
      created_at     INTEGER NOT NULL,
      last_login_at  INTEGER NOT NULL
    );

    -- One row per active session. The session token itself is never stored;
    -- only its peppered HMAC (session_lookup) so a DB leak cannot be used to
    -- hijack sessions.
    CREATE TABLE IF NOT EXISTS auth_sessions (
      session_lookup TEXT PRIMARY KEY,
      google_sub     TEXT NOT NULL REFERENCES auth_accounts(google_sub),
      created_at     INTEGER NOT NULL,
      expires_at     INTEGER NOT NULL,
      last_used_at   INTEGER,
      user_agent     TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_google_sub ON auth_sessions(google_sub);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON auth_sessions(expires_at);
  `;

/** Drive refresh-token grants (encrypted at rest; see drive-repository.js). */
export const DRIVE_SCHEMA = `
    CREATE TABLE IF NOT EXISTS drive_grants (
      google_sub     TEXT PRIMARY KEY,
      refresh_cipher TEXT NOT NULL,
      scopes         TEXT NOT NULL,
      granted_at     INTEGER NOT NULL,
      updated_at     INTEGER NOT NULL,
      revoked_at     INTEGER
    );
  `;

/** Customer activation / support requests. */
export const ACTIVATION_REQUESTS_SCHEMA = `
    -- Customer requests for activation or support (mirrors
    -- supabase/migrations/003_activation_requests.sql, in SQLite types).
    CREATE TABLE IF NOT EXISTS activation_requests (
      id                TEXT PRIMARY KEY,
      type              TEXT NOT NULL
                        CHECK (type IN ('activation','device_transfer','license_issue','support')),
      status            TEXT NOT NULL DEFAULT 'new'
                        CHECK (status IN ('new','in_progress','completed','rejected')),
      store_name        TEXT NOT NULL,
      requester_name    TEXT NOT NULL,
      contact           TEXT,
      description       TEXT NOT NULL,
      app_version       TEXT,
      platform          TEXT,
      install_id        TEXT,
      google_sub        TEXT,
      linked_license_id TEXT,
      admin_note        TEXT,
      resolved_by       TEXT,
      resolved_at       INTEGER,
      created_at        INTEGER NOT NULL,
      updated_at        INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_activation_requests_status ON activation_requests(status);
    CREATE INDEX IF NOT EXISTS idx_activation_requests_created ON activation_requests(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_activation_requests_google_sub ON activation_requests(google_sub);
`;

/**
 * Sign-ins in flight (OAuth state → PKCE verifier), kept on disk where the
 * process may restart between "go to Google" and "back from Google".
 */
export const OAUTH_PENDING_SCHEMA = `
    CREATE TABLE IF NOT EXISTS oauth_pending (
      state      TEXT PRIMARY KEY,
      payload    TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_oauth_pending_expires ON oauth_pending(expires_at);
`;

/** Everything, in dependency order. */
export const ALL_SCHEMAS = [LICENSE_SCHEMA, AUTH_SCHEMA, DRIVE_SCHEMA, ACTIVATION_REQUESTS_SCHEMA, OAUTH_PENDING_SCHEMA];
