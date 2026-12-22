/**
 * Store Hub on Cloudflare Workers.
 *
 * Three pieces:
 *
 *  1. The Worker below. Static files (the shop, /admin, /download, /privacy,
 *     /terms) are served by Workers Static Assets straight from the edge and
 *     never reach this code. Only /api/* and /.well-known/* run it.
 *
 *  2. `StoreHub`, one SQLite-backed Durable Object that holds all the data and
 *     runs the existing Node backend (server/src) unchanged: the same services,
 *     the same request handler, behind node:http, with the repositories talking
 *     to the object's own SQLite through server/src/do-sqlite.js.
 *
 * One object, by name, so every request sees the same database and the same
 * in-memory rate limiter. A shop's traffic is a handful of requests a minute;
 * one object handles about a thousand a second.
 *
 *  3. `ShopData`, one object per account, holding that shop's own data
 *     (server/src/shop-store.js). No Node server inside, so it can sleep
 *     between requests. The Worker is the only way in: /api/shop/*.
 */

import { DurableObject } from 'cloudflare:workers';
import { createServer } from 'node:http';
import { handleAsNodeRequest } from 'cloudflare:node';

import { buildApplication } from '../server/src/index.js';
import { createRequestHandler } from '../server/src/http.js';
import { createLicenseRepository } from '../server/src/repository.js';
import { createAuthRepository } from '../server/src/auth-repository.js';
import { createDriveRepository } from '../server/src/drive-repository.js';
import { ALL_SCHEMAS } from '../server/src/sqlite-schema.js';
import { createDurableDb, createDurablePgClient, createDurablePkceStore, applySchemas } from '../server/src/do-sqlite.js';
import { createDurableDataPorter } from '../server/src/data-porter.js';
import { createShopStore, runShopOperation } from '../server/src/shop-store.js';
import { handleShopRequest } from '../server/src/shop-routes.js';

/** Expired sessions are swept on this interval (the Node server did it hourly). */
const SWEEP_MS = 60 * 60 * 1000;

/** Only string bindings are configuration; objects (ASSETS, STORE) are not. */
function stringEnv(env) {
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') out[key] = value;
  }
  return out;
}

export class StoreHub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ready = null;
    // Schema before anything reads, and before any request is let in.
    ctx.blockConcurrencyWhile(async () => {
      applySchemas(ctx.storage.sql, ALL_SCHEMAS);
    });
  }

  /** Builds the backend once per object instance. */
  boot() {
    if (!this.ready) {
      this.ready = (async () => {
        const db = createDurableDb(this.ctx.storage.sql);
        const app = await buildApplication({
          env: stringEnv(this.env),
          adapters: {
            openLicenseDatabase: (_file, { clock }) => createLicenseRepository(db, { clock }),
            openAuthDatabase: async (_file, { clock, pepper }) => ({ db, repo: createAuthRepository(db, { clock, pepper }) }),
            openDriveDatabase: async (_file, { clock, pepper }) => ({ db, repo: createDriveRepository(db, { clock, pepper }) }),
          },
          pgClient: createDurablePgClient(this.ctx.storage.sql),
          checkDatabase: () => this.ctx.storage.sql.exec('SELECT 1').toArray(),
          dataPorter: createDurableDataPorter(
            this.ctx.storage.sql,
            (fn) => this.ctx.storage.transactionSync(fn),
          ),
          pkceStore: createDurablePkceStore(this.ctx.storage.sql),
          log: (message, detail) => console.log(message, detail === undefined ? '' : detail),
        });
        this.app = app;
        const handle = createRequestHandler({
          licenseService: app.licenseService,
          authService: app.authService,
          adminService: app.adminService,
          activationRequestService: app.activationRequestService,
          driveService: app.driveService,
          checkDatabase: app.checkDatabase,
          dataPorter: app.dataPorter,
          config: app.config,
          log: app.log,
        });
        const server = createServer((req, res) => {
          handle(req, res).catch((err) => {
            app.log('handler escaped', err);
            if (!res.headersSent) res.writeHead(500);
            res.end();
          });
        });
        // Port 0: the runtime picks a free routing key. A fixed number collides
        // when the runtime starts a fresh instance of this object in an isolate
        // where an earlier instance already registered that key.
        await new Promise((resolve) => server.listen(0, resolve));
        this.port = server.address().port;
        if ((await this.ctx.storage.getAlarm()) === null) {
          await this.ctx.storage.setAlarm(Date.now() + SWEEP_MS);
        }
      })().catch((err) => {
        this.ready = null; // let the next request retry instead of wedging the object
        throw err;
      });
    }
    return this.ready;
  }

  async fetch(request) {
    try {
      await this.boot();
    } catch (err) {
      console.error('boot failed', err && err.message);
      return Response.json(
        { ok: false, error: { code: 'CONFIGURATION_ERROR', message: 'The server is not configured.' } },
        { status: 503 },
      );
    }
    return handleAsNodeRequest(this.port, request);
  }

  /**
   * Who a session belongs to, for /api/shop/*. Called by the Worker only.
   * @returns {Promise<{googleSub: string, licensed: boolean}|null>}
   */
  async identify(token) {
    await this.boot();
    const me = this.app.authService.getMe(token);
    if (!me) return null;
    const { googleSub } = me.account;
    const row = this.ctx.storage.sql.exec(
      `SELECT 1 FROM licenses WHERE linked_account_id = ? AND status = 'active'
         AND (expires_at IS NULL OR expires_at > ?) LIMIT 1`,
      googleSub, Date.now(),
    ).toArray()[0];
    return { googleSub, licensed: Boolean(row) };
  }

  async alarm() {
    try {
      await this.boot();
      const removed = this.app.authRepository.cleanupExpiredSessions();
      if (removed) console.log(`removed ${removed} expired session(s)`);
    } finally {
      await this.ctx.storage.setAlarm(Date.now() + SWEEP_MS);
    }
  }
}

/** One shop's saved data. Its name is the owner's Google account id. */
export class ShopData extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.store = createShopStore({
      sql: ctx.storage.sql,
      transaction: (fn) => ctx.storage.transactionSync(fn),
      size: () => ctx.storage.sql.databaseSize,
      changed: (event) => this.tell(event),
    });
    // Answered by the runtime while the object sleeps.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  /** Tells every open device that there is something to fetch. */
  tell(event) {
    const text = JSON.stringify(event);
    for (const socket of this.ctx.getWebSockets()) {
      try {
        socket.send(text);
      } catch {
        /* closing; that device asks again when it reconnects */
      }
    }
  }

  /** A device listening for changes. Hibernates: an idle socket costs nothing. */
  async fetch() {
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketClose(socket) {
    try { socket.close(); } catch { /* already closed */ }
  }

  async run(operation, text) {
    return runShopOperation(this.store, operation, text);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Android app links (apk/README.md): the file lives in download/, the
    // fixed address Android asks for is under /.well-known/.
    if (url.pathname === '/.well-known/assetlinks.json') {
      const res = await env.ASSETS.fetch(new URL('/download/assetlinks.json', url));
      return res.ok ? res : new Response('Not found', { status: 404 });
    }
    if (!url.pathname.startsWith('/api/')) {
      return env.ASSETS.fetch(request);
    }

    if (url.pathname.startsWith('/api/shop/')) {
      try {
        return await handleShopRequest(request, {
          enabled: env.STOREHUB_CLOUD_SAVE === 'on',
          identify: (token) => env.STORE.get(env.STORE.idFromName('storehub')).identify(token),
          run: (googleSub, operation, text) => env.SHOPS.get(env.SHOPS.idFromName(googleSub)).run(operation, text),
          listen: (googleSub, req) => env.SHOPS.get(env.SHOPS.idFromName(googleSub)).fetch(req),
        });
      } catch (err) {
        console.error('shop request failed', err && err.message);
        return Response.json({ ok: false, error: { code: 'SERVER_ERROR' } }, { status: 500 });
      }
    }

    // The backend rate-limits by client address. Behind Cloudflare that is
    // CF-Connecting-IP, set by Cloudflare itself; any X-Forwarded-For the
    // client sent is replaced so it cannot pick its own rate-limit bucket.
    const headers = new Headers(request.headers);
    headers.set('x-forwarded-for', request.headers.get('cf-connecting-ip') || 'unknown');
    const forwarded = new Request(request, { headers });

    const stub = env.STORE.get(env.STORE.idFromName('storehub'));
    return stub.fetch(forwarded);
  },
};
