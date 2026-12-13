const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const vm = require('node:vm');
const { findChrome, installChrome, signInWeb } = require('../src/chrome');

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

const LOGIN = JSON.stringify({ access_token: 'ACCESS', refresh_token: 'REFRESH', expires_in: 3000, token_type: 'Bearer', scope: 'customer', SameSite: 'Strict' });
const fakePage = (loaded = true) => {
  const sent = [];
  return { sent, send: async (method, params = {}) => { sent.push([method, params]); if (method === 'Network.setCookie') return { success: true }; if (method === 'Runtime.evaluate') return { result: { value: loaded } }; return {}; } };
};
/** Run the script Chrome is told to run before the page's own, against a pretend page. */
const runOn = (hostname, source, stored = null) => {
  const store = stored ? { 'persist:root': stored } : {};
  vm.runInNewContext(source, { location: { hostname }, localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; } } });
  return store['persist:root'] ? JSON.parse(store['persist:root']) : null;
};

test('signing the website in writes its saved login before the page runs, without the refresh token', async () => {
  const page = fakePage();
  await signInWeb(page, { login: LOGIN, url: 'https://www.todaytix.com/', wait: async () => {} });
  const names = page.sent.map(([m]) => m);
  assert.ok(names.indexOf('Page.addScriptToEvaluateOnNewDocument') < names.indexOf('Page.navigate'), 'the script is in place before loading');
  const source = page.sent.find(([m]) => m === 'Page.addScriptToEvaluateOnNewDocument')[1].source;
  const root = runOn('www.todaytix.com', source, JSON.stringify({ viewer: JSON.stringify({ customer: { data: 1 }, auth: { anonymous: [] } }), _persist: '{"version":-1,"rehydrated":true}' }));
  const viewer = JSON.parse(root.viewer);
  assert.equal(viewer.auth.data.access_token, 'ACCESS');
  assert.equal(viewer.auth.data.scope, 'customer');
  assert.deepEqual(viewer.auth.anonymous, [], 'the rest of the saved state is kept');
  assert.deepEqual(viewer.customer, { data: 1 });
  assert.ok(root._persist);
  const cookie = page.sent.find(([m]) => m === 'Network.setCookie')[1];
  assert.equal(cookie.name, 'bearer');
  assert.ok(!JSON.stringify(page.sent).includes('REFRESH'), 'the refresh token never reaches the window');
});

test('the login is written on TodayTix only, also on a profile with no saved state', async () => {
  const page = fakePage();
  await signInWeb(page, { login: LOGIN, url: 'https://www.todaytix.com/', wait: async () => {} });
  const source = page.sent.find(([m]) => m === 'Page.addScriptToEvaluateOnNewDocument')[1].source;
  assert.equal(runOn('ads.example.com', source), null);
  assert.equal(JSON.parse(runOn('www.todaytix.com', source).viewer).auth.data.access_token, 'ACCESS');
});

test('a page that never loads is an error, not a silently signed-out window', async () => {
  await assert.rejects(signInWeb(fakePage(false), { login: LOGIN, url: 'https://www.todaytix.com/', wait: async () => {}, tries: 3 }), /did not load/);
});
