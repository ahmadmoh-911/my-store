/** Welcome screen, refresh loader and pull-to-refresh wiring. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

function classesFor(type) {
  const added = [];
  vm.runInNewContext(read('js/boot-mode.js'), {
    performance: { getEntriesByType: () => (type ? [{ type }] : []) },
    document: { documentElement: { classList: { add: (c) => added.push(c) } } },
  });
  return added;
}

test('REFRESH: only a reload gets the short loader', () => {
  assert.deepEqual(classesFor('reload'), ['is-refresh']);
  assert.deepEqual(classesFor('navigate'), []);
  assert.deepEqual(classesFor(null), []);
});

test('REFRESH: decided in <head>, before the first paint', () => {
  const html = read('index.html');
  const tag = html.indexOf('src="js/boot-mode.js"');
  assert.ok(tag > 0 && tag < html.indexOf('</head>'));
  assert.ok(read('sw.js').includes("'./js/boot-mode.js'"));
});

test('REFRESH: the browser pull circle is off on the root element', () => {
  const html = read('css/base.css').match(/\nhtml \{[\s\S]*?\n\}/)[0];
  assert.match(html, /overscroll-behavior-y: none/);
});

test('GREETING: follows the time of day', async () => {
  const { greeting } = await import('../../js/utils.js');
  assert.equal(greeting(new Date(2026, 0, 1, 8)), 'صباح الخير');
  assert.equal(greeting(new Date(2026, 0, 1, 12)), 'مساء الخير');
});
