const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'ui', 'index.html'), 'utf8');
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);

test('the page has a script and it parses (a broken page shows nothing at all)', () => {
  assert.ok(scripts.length >= 1);
  scripts.forEach((code, i) => assert.doesNotThrow(() => new Function(code), `script ${i}`));
});

test('every button action in the page has a handler', () => {
  const code = scripts.join('\n');
  const used = new Set([...code.matchAll(/data-a="([a-z0-9]+)"/gi)].map((m) => m[1]));
  assert.ok(used.size > 10);
  for (const a of used) assert.ok(code.includes(`a === '${a}'`) || code.includes(`data-a="${a}"]`), `no handler for data-a="${a}"`);
});

test('every api route the page calls exists on the server', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'src', 'app.js'), 'utf8');
  const code = scripts.join('\n');
  const routes = new Set([...code.matchAll(/\bapi\('([a-z/]+)'/g)].map((m) => m[1]));
  assert.ok(routes.size > 10);
  for (const r of routes) assert.ok(server.includes(`/api/${r}'`), `the page calls api('${r}') but the server has no /api/${r}`);
});
