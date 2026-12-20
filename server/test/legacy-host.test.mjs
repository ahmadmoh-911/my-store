/** js/legacy-host.js: the old GitHub Pages and Render links forward to the live site. */
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SRC = readFileSync(fileURLToPath(new URL('../../js/legacy-host.js', import.meta.url)), 'utf8');

function run(href) {
  const u = new URL(href);
  let to = null;
  vm.runInNewContext(SRC, {
    location: { hostname: u.hostname, pathname: u.pathname, search: u.search, hash: u.hash, replace: (x) => { to = x; } },
  });
  return to;
}

test('LEGACY HOST: github.io forwards to the live server, keeping the screen', () => {
  assert.equal(run('https://ahmadmoh-911.github.io/my-store/#/pos'), 'https://my-store.ahmadmoh911.workers.dev/#/pos');
  assert.equal(run('https://ahmadmoh-911.github.io/my-store'), 'https://my-store.ahmadmoh911.workers.dev/');
  assert.equal(
    run('https://ahmadmoh-911.github.io/my-store/index.html?x=1#/reports'),
    'https://my-store.ahmadmoh911.workers.dev/index.html?x=1#/reports',
  );
});

test('LEGACY HOST: the old Render link forwards too, keeping the screen', () => {
  assert.equal(run('https://storehub-73p4.onrender.com/#/pos'), 'https://my-store.ahmadmoh911.workers.dev/#/pos');
  assert.equal(run('https://storehub-73p4.onrender.com/index.html?x=1#/reports'), 'https://my-store.ahmadmoh911.workers.dev/index.html?x=1#/reports');
});

test('LEGACY HOST: does nothing on the live site, localhost or the Android app', () => {
  assert.equal(run('https://my-store.ahmadmoh911.workers.dev/#/pos'), null);
  assert.equal(run('http://localhost:8787/'), null);
  assert.equal(run('https://localhost/'), null);
});

test('LEGACY HOST: loaded first in index.html and precached for offline boot', () => {
  const html = readFileSync(fileURLToPath(new URL('../../index.html', import.meta.url)), 'utf8');
  const sw = readFileSync(fileURLToPath(new URL('../../sw.js', import.meta.url)), 'utf8');
  const tag = html.indexOf('js/legacy-host.js');
  assert.ok(tag > 0 && tag < html.indexOf('<link rel="stylesheet"'), 'runs before the app loads');
  assert.ok(sw.includes("'./js/legacy-host.js'"), 'in the service worker precache');
});
