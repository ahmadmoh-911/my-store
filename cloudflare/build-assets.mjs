/**
 * Builds cloudflare/public/: exactly the files the Node server would serve
 * (same allowlist as server/src/http.js), plus the _headers and _redirects
 * files Workers Static Assets reads.
 *
 * Run from anywhere: `node cloudflare/build-assets.mjs`.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { staticSecurityHeaders } from '../server/src/http.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const OUT = path.join(HERE, 'public');

const ROOT_FILES = ['index.html', 'manifest.json', 'sw.js'];
const DIRS = ['css', 'fonts', 'icons', 'js', 'vendor', 'admin', 'privacy', 'terms', 'download'];
const EXTS = new Set(['.html', '.js', '.css', '.json', '.svg', '.png', '.jpg', '.jpeg', '.webp', '.ico', '.woff2', '.woff', '.ttf']);

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

let count = 0;
for (const file of ROOT_FILES) {
  cpSync(path.join(ROOT, file), path.join(OUT, file));
  count += 1;
}
function copyDir(rel) {
  const abs = path.join(ROOT, rel);
  if (!existsSync(abs)) return;
  for (const name of readdirSync(abs)) {
    if (name.startsWith('.')) continue;
    const childRel = path.join(rel, name);
    const childAbs = path.join(ROOT, childRel);
    if (statSync(childAbs).isDirectory()) {
      copyDir(childRel);
      continue;
    }
    const ext = path.extname(name).toLowerCase();
    const isApk = rel === 'download' && name === 'storehub.apk';
    if (!EXTS.has(ext) && !isApk) continue;
    mkdirSync(path.join(OUT, rel), { recursive: true });
    cpSync(childAbs, path.join(OUT, childRel));
    count += 1;
  }
}
for (const dir of DIRS) copyDir(dir);

// Same headers the Node server sends. HTML gets the page policy; everything
// gets nosniff. Code and markup revalidate on every load; fonts, icons and the
// vendored libraries are cached for a day.
const { 'x-content-type-options': _nosniff, ...page } = staticSecurityHeaders('.html', { env: 'production' });
const plain = staticSecurityHeaders('.js', { env: 'production' });
const lines = (obj) => Object.entries(obj).map(([k, v]) => `  ${k}: ${v}`).join('\n');
const headers = `/*
${lines(plain)}
  cache-control: no-cache

/
${lines(page)}

/*.html
${lines(page)}

/admin/
${lines(page)}

/privacy/
${lines(page)}

/terms/
${lines(page)}

/download/
${lines(page)}

/fonts/*
  ! cache-control
  cache-control: public, max-age=86400

/icons/*
  ! cache-control
  cache-control: public, max-age=86400

/vendor/*
  ! cache-control
  cache-control: public, max-age=86400

/download/storehub.apk
  content-disposition: attachment; filename="storehub.apk"
`;
writeFileSync(path.join(OUT, '_headers'), headers);

// Google's consent screen links to the old file names.
writeFileSync(path.join(OUT, '_redirects'), '/privacy.html /privacy/ 301\n/terms.html /terms/ 301\n');

console.log(`cloudflare/public: ${count} files`);
