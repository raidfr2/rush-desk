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

const fn = (name) => { const code = scripts.join('\n').replace(/\r/g, ''), a = code.indexOf(`function ${name}(`); return code.slice(a, code.indexOf('\n}\n', a)); };

test('each accounts tab has its own AYCD key; other PCs and updates stay on Settings', () => {
  assert.ok(fn('accountsView').includes('inboxCard(kind)'));
  assert.ok(!fn('extraCards').includes('inboxCard'));
  assert.ok(!fn('accountsView').includes('syncCard'));
  assert.ok(fn('extraCards').includes('syncCard'));
  assert.match(fn('settingsView'), /<\/form><div id="extras">\$\{extraCards\(\)\}<\/div>/);   // outside the form, so typing a key is not an unsaved setting
});

test('every show on Shows starts unfolded, and one that was folded stays folded', () => {
  assert.match(fn('showList'), /filter\(\(s\) => !closedShows\.has\(s\.id\)\)\.forEach/);
  assert.ok(!scripts.join('\n').includes('openShows'));
});

test('unfolding all shows asks once per show, only a few at a time', async () => {
  let running = 0, most = 0; const asked = [];
  const api = async (route) => { asked.push(route); most = Math.max(most, ++running); await new Promise((r) => setTimeout(r, 5)); running--; return { windows: [route] }; };
  const windowsOf = new Function('api', `const winCache = {}, winWaiting = []; let winRunning = 0;\n${fn('winTurn')}\n}\n${fn('windowsOf')}\n}\nreturn windowsOf;`)(api);
  const ids = Array.from({ length: 30 }, (_, i) => i + 1);
  const lists = await Promise.all([...ids, ...ids].map((id) => windowsOf(id)));   // a redraw while loading asks again
  assert.equal(asked.length, 30);
  assert.equal(most, 6);
  assert.deepEqual(lists[0], ['windows?showId=1']);
});
