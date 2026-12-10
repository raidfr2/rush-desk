const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { findChrome, installChrome } = require('../src/chrome');

const fakeChrome = () => { const exe = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rd-ch-')), 'chrome.exe'); fs.writeFileSync(exe, ''); return exe; };
const none = { candidates: [], registry: () => [] };

test('a wrong Chrome path falls back to the usual places, then to what Windows has registered', () => {
  const usual = fakeChrome(), registered = fakeChrome();
  assert.equal(findChrome('Z:\\nope\\chrome.exe', { candidates: [usual], registry: () => [registered] }), usual);
  assert.equal(findChrome('Z:\\nope\\chrome.exe', { candidates: [], registry: () => [registered] }), registered);
  assert.equal(findChrome('Z:\\nope\\chrome.exe', none), null);
});

test('a pasted path with quotes, or just the folder, is understood', () => {
  const exe = fakeChrome();
  assert.equal(findChrome(`"${exe}"`, none), exe);
  assert.equal(findChrome(path.dirname(exe), none), exe);
  assert.equal(findChrome(path.dirname(path.dirname(exe)) + '\\no-such-folder', none), null);
});

test('Chrome is installed with winget when Windows has it', async () => {
  const ran = [];
  await installChrome({ run: async (exe, args) => ran.push([exe, args]), download: async () => { throw new Error('must not download'); } });
  assert.equal(ran.length, 1);
  assert.equal(ran[0][0], 'winget');
  assert.ok(ran[0][1].includes('Google.Chrome'));
});

test('without winget, Google\'s own installer is downloaded and run', async () => {
  const ran = [];
  let from = '';
  await installChrome({
    run: async (exe, args) => { if (exe === 'winget') throw new Error('not found'); ran.push([exe, args, fs.readFileSync(exe, 'utf8')]); },
    download: async (url) => { from = url; return new Response('SETUP'); },
  });
  assert.match(from, /^https:\/\/dl\.google\.com\//);
  assert.deepEqual(ran[0].slice(1), [['/silent', '/install'], 'SETUP']);
  assert.ok(!fs.existsSync(ran[0][0]), 'the installer is removed afterwards');
});

test('a failed install says what to do', async () => {
  await assert.rejects(installChrome({ run: async () => { throw new Error('no'); }, download: async () => new Response('', { status: 404 }) }), /Chrome could not be installed.*google\.com\/chrome/);
});
