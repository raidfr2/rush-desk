const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { createUpdater, newer } = require('../src/update');

const fakeExe = (n = 2e6) => { const b = Buffer.alloc(n, 1); b.writeUInt16LE(0x5a4d, 0); return b; };
function setup(release, exeBytes = fakeExe()) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-update-'));
  const exePath = path.join(dir, 'RushDesk.exe');
  fs.writeFileSync(exePath, 'OLD');
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    if (url.includes('/releases/latest')) return release ? { ok: true, status: 200, json: async () => release } : { ok: false, status: 404 };
    return { ok: true, status: 200, arrayBuffer: async () => exeBytes };
  };
  return { dir, exePath, calls, fetch };
}
const rel = (tag, size) => ({ tag_name: tag, assets: [{ name: 'RushDesk.exe', browser_download_url: 'https://dl/RushDesk.exe', url: 'https://api/asset', size }] });

test('versions compare numerically', () => {
  assert.equal(newer('1.0.10', '1.0.9'), true);
  assert.equal(newer('v1.1.0', '1.0.9'), true);
  assert.equal(newer('1.0.0', '1.0.0'), false);
  assert.equal(newer('junk', '1.0.0'), false);
});

test('a newer release replaces the exe and keeps the old one aside', async () => {
  const s = setup(rel('v1.1.0', 2e6));
  const u = createUpdater({ version: '1.0.0', exePath: s.exePath, fetch: s.fetch, onReady: () => {} });
  const st = await u.check();
  assert.equal(st.ready, true);
  assert.equal(st.latest, '1.1.0');
  assert.equal(fs.statSync(s.exePath).size, 2e6);
  assert.equal(fs.readFileSync(path.join(s.dir, 'RushDesk.old.exe'), 'utf8'), 'OLD');
  assert.equal(fs.existsSync(path.join(s.dir, 'RushDesk.new.exe')), false);
});

test('nothing happens when already on the latest version', async () => {
  const s = setup(rel('v1.0.0', 2e6));
  const st = await createUpdater({ version: '1.0.0', exePath: s.exePath, fetch: s.fetch }).check();
  assert.equal(st.ready, false);
  assert.equal(fs.readFileSync(s.exePath, 'utf8'), 'OLD');
  assert.equal(s.calls.length, 1);
});

test('a bad download never touches the working exe', async () => {
  const s = setup(rel('v1.1.0', 2e6), Buffer.from('<html>not a program</html>'));
  const st = await createUpdater({ version: '1.0.0', exePath: s.exePath, fetch: s.fetch }).check();
  assert.equal(st.ready, false);
  assert.match(st.error, /not a program/);
  assert.equal(fs.readFileSync(s.exePath, 'utf8'), 'OLD');
});

test('an incomplete download is rejected', async () => {
  const s = setup(rel('v1.1.0', 3e6));
  const st = await createUpdater({ version: '1.0.0', exePath: s.exePath, fetch: s.fetch }).check();
  assert.match(st.error, /incomplete/);
  assert.equal(fs.readFileSync(s.exePath, 'utf8'), 'OLD');
});

test('no release yet is reported, not thrown; and the leftover old exe is removed at start', async () => {
  const s = setup(null);
  fs.writeFileSync(path.join(s.dir, 'RushDesk.old.exe'), 'x');
  const u = createUpdater({ version: '1.0.0', exePath: s.exePath, fetch: s.fetch });
  assert.equal(fs.existsSync(path.join(s.dir, 'RushDesk.old.exe')), false);
  assert.match((await u.check()).error, /no release/);
});

test('a dev run (not packed) never updates', async () => {
  const s = setup(rel('v9.0.0', 2e6));
  await createUpdater({ version: '1.0.0', exePath: s.exePath, fetch: s.fetch, packed: false }).check();
  assert.equal(s.calls.length, 0);
});

test('a newer release on GitHub is flagged as available, even before its download finishes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-upd-'));
  const fetchStub = async () => ({ status: 200, ok: true, json: async () => ({ tag_name: 'v9.9.9', assets: [] }) });
  const up = createUpdater({ version: '1.6.10', exePath: path.join(dir, 'RushDesk.exe'), fetch: fetchStub, packed: true });
  assert.equal(up.status().available, false);
  await up.check();
  assert.equal(up.status().latest, '9.9.9');
  assert.equal(up.status().available, true);
  assert.match(up.status().error, /has no RushDesk.exe/);
});
