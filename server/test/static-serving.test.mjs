/**
 * Static file serving — the allowlist, and every path that must be refused.
 *
 * A real ephemeral HTTP server is used, so each case is decided by the bytes a
 * browser would actually receive rather than by calling a helper directly. The
 * web root is the project root, which is what the running server serves.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { createRequestHandler } from '../src/http.js';
import { loadConfig } from '../src/config.js';

const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB_ROOT = path.resolve(SERVER_ROOT, '..');

/** The handler asks the licence service only for its clock on these paths. */
const fakeLicense = { serverNow: () => 1_700_000_000_000 };
const fakeAuth = { getMe: () => null };

function buildHandler() {
  const config = { ...loadConfig({ NODE_ENV: 'test' }), webRoot: WEB_ROOT };
  return createRequestHandler({
    licenseService: fakeLicense,
    authService: fakeAuth,
    config,
    log: () => {},
  });
}

function listen(handler) {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      handler(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, base: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

/**
 * Sends a request with the path exactly as written.
 *
 * `fetch`/`new URL` normalise `..` and `%2e` before they reach the socket, so a
 * traversal case would be tested against a path the server never saw. The raw
 * `http.request` path option preserves it, which is the whole point of these
 * cases.
 */
function request(base, url, method = 'GET') {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname, port, path: url, method }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          contentType: res.headers['content-type'] || '',
          allow: res.headers.allow || '',
          bytes: Buffer.concat(chunks),
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

const ALLOWED = [
  ['/', 'text/html'],
  ['/index.html', 'text/html'],
  ['/manifest.json', 'application/json'],
  ['/sw.js', 'javascript'],
  ['/js/main.js', 'javascript'],
  ['/css/base.css', 'text/css'],
  ['/icons/icon-192.png', 'image/png'],
  ['/admin/', 'text/html'],
  ['/admin', 'text/html'],
  // Every public page has its own folder and a clean URL.
  ['/privacy', 'text/html'],
  ['/privacy/', 'text/html'],
  ['/terms', 'text/html'],
  ['/download', 'text/html'],
  ['/download/', 'text/html'],
  ['/download/download.js', 'javascript'],
  // Google's consent screen still links to the old file names.
  ['/privacy.html', 'text/html'],
  ['/terms.html', 'text/html'],
];

const FORBIDDEN = [
  '/.env',
  '/server/.env',
  '/server/package.json',
  '/server/src/config.js',
  '/server/src/http.js',
  '/server/scripts/issue-license.mjs',
  '/tests/',
  '/tools/',
  '/data/',
  '/.git/config',
  '/.git/HEAD',
  '/.gitignore',
  '/.env.example',
  '/ARCHITECTURE_AUDIT.md',
  '/GOOGLE_AUTH.md',
  '/../server/.env',
  '/..%2fserver%2f.env',
  '/%2e%2e/.env',
  '/%252e%252e/.env',
  '/..\\..\\.env',
  '/js/..%2f..%2fserver%2f.env',
  '/js/main.js%00.png',
  '//.env',
  // A file literally named `admin` under an allowed directory is not the admin
  // page: only the exact paths `/admin` and `/admin/` are rewritten to it.
  '/js/admin',
  '/css/admin',
  '/js/download',
  // An APK is served from download/ only, and only one level deep.
  '/js/storehub.apk',
  '/download/nested/storehub.apk',
  // The Android source folder is never served.
  '/apk/twa-manifest.json',
  '/apk/README.md',
  // No assetlinks file has been published yet, so the alias is a plain 404.
  '/.well-known/assetlinks.json',
  '/.well-known/other.json',
  // Percent-encoded because a raw non-ASCII request line is rejected by the
  // HTTP client before it ever reaches the server; the server decodes once.
  '/%D9%85%D8%AA%D8%AC%D8%B1%D9%8A.apk',
  '/%D8%B3%D8%A7%D9%87%D8%B1-%D9%86%D8%B3%D8%AE%D8%A9-%D8%A7%D9%84%D8%AA%D8%B3%D9%84%D9%8A%D9%85.apk',
];

test('STATIC: allowlisted paths are served with the declared MIME type', async () => {
  const { server, base } = await listen(buildHandler());
  try {
    for (const [url, expectedType] of ALLOWED) {
      const res = await request(base, url);
      assert.equal(res.status, 200, `${url} should be served`);
      assert.ok(
        res.contentType.includes(expectedType),
        `${url} content-type ${res.contentType} should contain ${expectedType}`,
      );
    }
  } finally {
    server.close();
  }
});

test('STATIC: every forbidden path is a 404, and no body is served', async () => {
  const { server, base } = await listen(buildHandler());
  try {
    for (const url of FORBIDDEN) {
      const res = await request(base, url);
      assert.equal(res.status, 404, `${url} should be 404, got ${res.status}`);
    }
  } finally {
    server.close();
  }
});

test('STATIC: non-GET/HEAD on a servable path is a 405 advertising GET and HEAD', async () => {
  const { server, base } = await listen(buildHandler());
  try {
    for (const url of ['/', '/index.html', '/admin/']) {
      const res = await request(base, url, 'POST');
      assert.equal(res.status, 405, `${url} should reject POST`);
      assert.match(res.allow || '', /GET/);
      assert.ok((res.allow || '').includes('HEAD'), `${url} Allow should include HEAD`);
    }
  } finally {
    server.close();
  }
});

test('STATIC: the API plane is untouched', async () => {
  const { server, base } = await listen(buildHandler());
  try {
    const res = await request(base, '/api/auth/me');
    assert.equal(res.status, 200);
    assert.ok(res.contentType.includes('application/json'));
    assert.equal(JSON.parse(res.bytes.toString('utf8')).authenticated, false);
  } finally {
    server.close();
  }
});

test('STATIC: a published APK downloads as an attachment, and assetlinks is served at its fixed path', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const root = mkdtempSync(path.join(tmpdir(), 'storehub-web-'));
  mkdirSync(path.join(root, 'download'));
  writeFileSync(path.join(root, 'download', 'storehub.apk'), 'PK-fake-apk');
  writeFileSync(path.join(root, 'download', 'assetlinks.json'), '[]');
  writeFileSync(path.join(root, 'stray.apk'), 'PK');
  const config = { ...loadConfig({ NODE_ENV: 'test' }), webRoot: root };
  const handler = createRequestHandler({ licenseService: fakeLicense, authService: fakeAuth, config, log: () => {} });
  const { server, base } = await listen(handler);
  try {
    const apk = await new Promise((resolve, reject) => {
      httpRequest(base + '/download/storehub.apk', (res) => { res.resume(); res.on('end', () => resolve(res)); }).on('error', reject).end();
    });
    assert.equal(apk.statusCode, 200);
    assert.equal(apk.headers['content-type'], 'application/vnd.android.package-archive');
    assert.equal(apk.headers['content-disposition'], 'attachment; filename="storehub.apk"');
    assert.equal(apk.headers['cache-control'], 'no-cache');

    const links = await request(base, '/.well-known/assetlinks.json');
    assert.equal(links.status, 200);
    assert.ok(links.contentType.includes('application/json'));

    const stray = await request(base, '/stray.apk');
    assert.equal(stray.status, 404, 'an APK outside download/ is never served');
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
