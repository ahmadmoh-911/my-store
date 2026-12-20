/**
 * `node server/src/index.js` — runs the licence, auth and admin backend.
 *
 * Wiring only: read config, open the databases, build the services, listen. No
 * logic belongs here; anything that does is logic that the tests cannot reach
 * without starting a socket.
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig, assertProductionRedirectUris, assertPostgresConfigured } from './config.js';
import { createLicenseService } from './service.js';
import { createAuthService } from './auth-service.js';
import { createDriveService } from './drive-service.js';
import { createAdminLicenseService } from './admin-service.js';
import { describeAdminConfiguration } from './admin-authorization.js';
import { createLicenseServer } from './http.js';
import { createActivationRequestService } from './activation-requests.js';
import { createDataPorter } from './data-porter.js';

/**
 * Builds every service the backend exposes.
 *
 * Async only because the adapters are loaded dynamically. Without `adapters`
 * this opens PostgreSQL and nothing else — Phase 4 removed the SQLite runtime,
 * so there is no local-file path and no fallback: a missing or malformed
 * SUPABASE_DB_URL fails here, in milliseconds, with `assertPostgresConfigured`.
 *
 * `adapters` is a *test-only* seam. The unit suite injects its in-memory
 * adapters so this wiring graph stays exercised without a live PostgreSQL;
 * production code never passes it, and with it absent the PostgreSQL path
 * above is the only one taken.
 *
 * @param {{env?: NodeJS.ProcessEnv, adapters?: {
 *   openLicenseDatabase: Function,
 *   openAuthDatabase: Function,
 *   openDriveDatabase: Function,
 * }}} [options]
 * @returns {Promise<{
 *   config: object,
 *   licenseService: object,
 *   authService: object,
 *   adminService: object,
 *   log: (message: string, detail?: unknown) => void,
 *   close: () => void,
 * }>}
 */
export async function buildApplication(options = {}) {
   const config = loadConfig(options.env ?? process.env);

   // Before anything is opened or created, so a production start that would put
   // every Google flow back on one shared redirect URI fails here with the list
   // of variables to set, instead of shipping an admin portal and a Drive connect
   // that can never receive Google's redirect.
   assertProductionRedirectUris(config);

   let openLicenseDatabase;
   let openAuthDatabase;
   let openDriveDatabase;
   let pgClient = null;
   if (options.adapters) {
     // Test-only seam (see the JSDoc above). No PostgreSQL client is created:
     // pgClient stays null and the injected adapters ignore it.
     ({ openLicenseDatabase, openAuthDatabase, openDriveDatabase } = options.adapters);
   } else {
     // Phase 4: PostgreSQL is the only backend. This throws before anything is
     // opened when SUPABASE_DB_URL is missing, malformed, or not a postgres URL
     // — there is deliberately no SQLite branch left to fall back to.
     assertPostgresConfigured(config);

     const pgLicense = await import('./pg-license-repository.js');
     const pgAuth = await import('./pg-auth-repository.js');
     const pgDrive = await import('./pg-drive-repository.js');
     const { createSupabaseClient } = await import('./pg.js');
     // One shared pool for every repository. Creating the client is cheap; the
     // boot check below is what makes a bad connection fail loudly instead of
     // surfacing as a confusing first-request hang.
     pgClient = createSupabaseClient(config);
     openLicenseDatabase = pgLicense.openLicenseDatabase;
     openAuthDatabase = pgAuth.openAuthDatabase;
     openDriveDatabase = pgDrive.openDriveDatabase;
   }

   /** @param {string} message @param {unknown} [detail] */
   const log = options.log ?? ((message, detail) => {
     if (detail === undefined) {
       process.stdout.write(`${new Date().toISOString()} ${message}\n`);
     } else {
       process.stdout.write(
         `${new Date().toISOString()} ${message} ${safeJson(detail)}\n`,
       );
     }
   });

   const clock = () => Date.now();

   // A caller that brings its own adapters may also bring a node-postgres-shaped
   // client for the activation-request service (the Cloudflare Durable Object
   // does; see do-sqlite.js). It is not the synchronous pg.js client, so the
   // boot check below does not apply to it.
   const requestsClient = options.adapters ? (options.pgClient ?? null) : pgClient;

   if (pgClient) {
     // PostgreSQL mode: verify the connection synchronously at boot. A missing,
     // invalid, or unreachable SUPABASE_DB_URL therefore stops the server fast
     // with a clear message instead of a silent SQLite fallback or a first-call
     // hang. The error text is classified and never contains the credentials.
     let pgHost = 'unknown';
     try {
       pgHost = config.supabaseDbUrl ? new URL(config.supabaseDbUrl).hostname : 'unknown';
     } catch {}
     try {
       pgClient.query('SELECT 1');
     } catch (err) {
       try { pgClient.close(); } catch {}
       throw new Error(
         `PostgreSQL mode is enabled but the database is unreachable ` +
         `(host=${pgHost}): ${err.message}`,
       );
     }
   }

   // Note the two different shapes, which is easy to get backwards:
   // `openLicenseDatabase` hands back the repository itself, while
   // `openAuthDatabase` hands back `{ db, repo }`. Reading `.repo` off the
   // licence one yields undefined and the first request fails with a confusing
   // "cannot read property of undefined" — so the licence repository is used
   // directly here and a test builds this same graph to keep it honest.
   //
   // The leading `null` is the old filesystem-path argument. No path exists any
   // more (Phase 4): PostgreSQL ignores it, and the test seam closes over its
   // own file when it needs one.
   const licenseRepository = openLicenseDatabase(null, { clock, config, pgClient });
   const licenseService = createLicenseService({ repository: licenseRepository, config, clock, log });

   const authDb = await openAuthDatabase(null, {
     clock,
     pepper: config.pepper,
     config,
     pgClient,
   });

   // The Drive grant lives in PostgreSQL, in its own `drive_grants` table and
   // never beside licence or account rows — a long-lived credential must not
   // share storage with data whose leak would be less damaging. See
   // ./drive-repository.js for why those must stay separate.
   const driveDb = await openDriveDatabase(null, {
     clock,
     pepper: config.pepper,
     config,
     pgClient,
   });

   // Drive first: the auth service needs the grant sink in order to record a
   // Drive grant, and the sink is the drive service. Injected as a plain function
   // rather than importing the service into auth-service.js, which keeps the
   // OAuth flow unaware that a Drive store exists and keeps the refresh token on
   // a path from the token exchange straight into encrypted storage.
   const driveService = createDriveService({
     driveRepository: driveDb.repo,
     config,
     clock,
     log,
   });

   const authService = createAuthService({
     pkceStore: options.pkceStore ?? null,
     authRepository: authDb.repo,
     config,
     clock,
     log,
     driveGrantSink: driveService,
   });

   const adminService = createAdminLicenseService({
     licenseService,
     repository: licenseRepository,
     clock,
     log,
   });

   // Activation requests: a small self-contained service on the shared
   // PostgreSQL pool. Accepts submissions from any customer (no session
   // required) and lists/updates for admins (session + admin sub required).
   const activationRequestService = createActivationRequestService({
     pgClient: requestsClient,
     clock,
     log,
   });

   return {
     config,
     licenseService,
     authService,
     adminService,
     activationRequestService,
     driveService,
     // The repositories are returned alongside the services so a test can mint a
     // real session or read a real grant without this module growing a
     // test-only endpoint. They are wiring, and this function is wiring.
     authRepository: authDb.repo,
     driveRepository: driveDb.repo,
     licenseRepository,
     // Probed by GET /api/health. Null without PostgreSQL (tests), in which
     // case health reports db 'not-checked' rather than pretending.
     checkDatabase: options.checkDatabase ?? (pgClient ? () => pgClient.query('SELECT 1') : null),
     // Export only, from PostgreSQL (the source of the move to Cloudflare).
     dataPorter: options.dataPorter ?? (pgClient
       ? createDataPorter({ selectAll: (table) => pgClient.query(`SELECT * FROM ${table}`) })
       : null),
     log,
     close: () => {
       driveDb.repo.close();
       authDb.repo.close();
       licenseRepository.close();
     },
   };
}

/** @param {unknown} value @returns {string} */
function safeJson(value) {
  if (value instanceof Error) return value.stack || value.message;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** Starts the server when invoked directly. @returns {Promise<void>} */
async function main() {
   const { licenseService, authService, adminService, activationRequestService, driveService, authRepository, checkDatabase, dataPorter, config, log, close } =
     await buildApplication();

   const { listen } = createLicenseServer({ licenseService, authService, adminService, activationRequestService, driveService, checkDatabase, dataPorter, config, log });
   const address = await listen();

   log(`storehub licence backend listening on http://${address.host}:${address.port}`);
   log(`database postgresql host=${new URL(config.supabaseDbUrl).hostname} (SUPABASE_DB_URL, value not shown)`);
   log(`drive grants in PostgreSQL table drive_grants → "${config.drive.folderName}" in the customer's own Drive`);
   log(describeAdminConfiguration(config.admin));

   if (config.env !== 'production') {
     // Named explicitly, because a dev server that looks like production is how
     // a development pepper reaches a real deployment.
     log('DEVELOPMENT MODE — development pepper in use unless STOREHUB_PEPPER is set');
     if (!config.google.clientId) {
       log('Google OAuth not configured — auth endpoints will return configuration errors');
     }
   }

   // Expired sessions are refused on read but were never deleted, so the
   // table only ever grew. Sweep once at boot and then hourly; unref() so the
   // timer never keeps a shutting-down process alive.
   const sweepSessions = () => {
     try {
       const removed = authRepository.cleanupExpiredSessions();
       if (removed) log(`removed ${removed} expired session(s)`);
     } catch (err) {
       log('session cleanup failed', { message: err && err.message });
     }
   };
   sweepSessions();
   const sweepTimer = setInterval(sweepSessions, 60 * 60 * 1000);
   sweepTimer.unref();

   const shutdown = (signal) => {
     log(`${signal} received, closing`);
     clearInterval(sweepTimer);
     close();
     process.exit(0);
   };
   process.on('SIGINT', () => shutdown('SIGINT'));
   process.on('SIGTERM', () => shutdown('SIGTERM'));
   // Windows: a parent process cannot deliver SIGINT to a child console process
   // reliably (empirically it kills the child without running this handler),
   // while Ctrl+Break arrives as SIGBREAK every time. The Phase 4 shutdown proof
   // therefore drives CTRL_BREAK_EVENT; handling it here is what makes "clean
   // shutdown on signal" testable on this platform. Operational, not business
   // logic: the same close() runs either way.
   process.on('SIGBREAK', () => shutdown('SIGBREAK'));
}

// `import.meta.url === pathToFileURL(process.argv[1])` is the check for "run
// directly" that survives symlinks and Windows path quirks.
// pathToFileURL handles both POSIX ('/app/src/index.js') and Windows
// ('C:\\...') paths; hand-building 'file:///' + path produced 'file:////app/…'
// on Linux, so the server exited silently with code 0 inside Docker.
const invokedDirectly =
   Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (invokedDirectly) {
   main().catch((err) => {
     process.stderr.write(`failed to start: ${err.stack || err.message}\n`);
     process.exit(1);
   });
}