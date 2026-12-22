/** The browser's install offer: caught before the app loads, and never lost. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

function capture() {
  const stored = new Map([['storehub.app.installed', '1']]);
  const window = new EventTarget();
  vm.runInNewContext(read('js/install-capture.js'), {
    window,
    Event,
    localStorage: { setItem: (k, v) => stored.set(k, v), removeItem: (k) => stored.delete(k) },
  });
  return { window, stored };
}

test('INSTALL: the offer is kept, and announced for a late one', () => {
  const { window, stored } = capture();
  let announced = 0;
  window.addEventListener('saher:installable', () => { announced += 1; });
  const offer = new Event('beforeinstallprompt', { cancelable: true });
  window.dispatchEvent(offer);
  assert.equal(window.__saherInstallPrompt, offer);
  assert.equal(offer.defaultPrevented, true);
  assert.equal(announced, 1);
  assert.equal(stored.has('storehub.app.installed'), false, 'an offer means it is not installed');
});

test('INSTALL: once installed the offer is dropped and remembered', () => {
  const { window, stored } = capture();
  window.dispatchEvent(new Event('beforeinstallprompt'));
  stored.clear();
  window.dispatchEvent(new Event('appinstalled'));
  assert.equal(window.__saherInstallPrompt, null);
  assert.equal(stored.get('storehub.app.installed'), '1');
});

test('INSTALL: listening starts in <head>, before the app, and works offline', () => {
  const html = read('index.html');
  const tag = html.indexOf('<script src="js/install-capture.js"></script>');
  assert.ok(tag > 0 && tag < html.indexOf('</head>'));
  assert.ok(read('sw.js').includes("'./js/install-capture.js'"));
});
