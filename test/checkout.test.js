const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const { writeLoginCookie, createCheckout } = require('../src/checkout');

function profile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-'));
  const d = new DatabaseSync(path.join(dir, 'cookies.sqlite'));
  d.exec("CREATE TABLE moz_cookies (id INTEGER PRIMARY KEY, originAttributes TEXT NOT NULL DEFAULT '', name TEXT, value TEXT, host TEXT, path TEXT, expiry INTEGER, lastAccessed INTEGER, creationTime INTEGER, isSecure INTEGER, isHttpOnly INTEGER, sameSite INTEGER, UNIQUE (name, host, path, originAttributes))");
  d.close();
  return dir;
}
function rows(dir) {
  const d = new DatabaseSync(path.join(dir, 'cookies.sqlite'));
  const r = d.prepare('SELECT * FROM moz_cookies').all();
  d.close();
  return r;
}

test('writes one TodayTix login cookie and leaves other cookies alone', () => {
  const dir = profile();
  const d = new DatabaseSync(path.join(dir, 'cookies.sqlite'));
  d.exec("INSERT INTO moz_cookies (name,value,host,path) VALUES ('SID','google','.google.com','/')");
  d.close();
  writeLoginCookie(dir, 'first');
  writeLoginCookie(dir, 'second');
  const all = rows(dir);
  assert.equal(all.length, 2);
  assert.equal(all.find((c) => c.name === 'SID').value, 'google');
  const tt = all.find((c) => c.name === 'tt-app-auth');
  assert.equal(tt.value, 'second');
  assert.equal(tt.host, 'www.todaytix.com');
  assert.equal(tt.isSecure, 1);
});

test('opening checkout starts Chrome on a new empty profile for that account, and never touches the Firefox one', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-base-'));
  const saved = path.join(base, 'firefox-profile');
  fs.mkdirSync(saved);
  const calls = [];
  const co = createCheckout({ settings: () => ({ chromePath: process.execPath }), defaultProfile: saved, authCookie: async (id) => 'COOKIE-' + id,
    close: async () => { throw new Error('must not close anything'); }, chrome: async (o) => calls.push(o) });
  const url = 'https://www.todaytix.com/checkout/basket?holdId=1';
  await co.open({ url, accountId: 'A' });
  await co.open({ url, accountId: 'B' });
  assert.deepEqual(calls.map((c) => c.cookie), ['COOKIE-A', 'COOKIE-B']);
  assert.notEqual(calls[0].dir, calls[1].dir);
  for (const c of calls) { assert.notEqual(c.dir, saved); assert.equal(c.url, url + '&inApp=true'); assert.equal(path.dirname(c.dir), base); }
});

test('says plainly when Firefox is not where the settings point', async () => {
  const co = createCheckout({ settings: () => ({ firefoxPath: 'Z:\\nope\\firefox.exe', profileDir: '' }), defaultProfile: profile(), authCookie: async () => 'c', close: async () => {}, launch: () => {} });
  await assert.rejects(co.openAccount('a', 'x'), /Firefox was not found/);
});

const chromeSetup = (over = {}) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-base-'));
  const calls = [], saved = [];
  const co = createCheckout({ settings: () => ({ chromePath: 'Z:\\old\\chrome.exe', giftRandomProxy: false }), defaultProfile: path.join(base, 'firefox-profile'), authCookie: async (id) => 'COOKIE-' + id,
    chrome: async (o) => calls.push(o), find: () => 'C:\\found\\chrome.exe', install: async () => { throw new Error('must not install'); }, fixPath: (p) => saved.push(p), ...over });
  return { co, calls, saved, base };
};

test('the Login page button opens a new Chrome signed in as that account, and the wrong saved path is corrected', async () => {
  const { co, calls, saved, base } = chromeSetup();
  assert.deepEqual(await co.openAccountChrome('A', 'https://www.todaytix.com/'), { installed: false });
  assert.equal(calls[0].exe, 'C:\\found\\chrome.exe');
  assert.equal(calls[0].cookie, 'COOKIE-A');
  assert.equal(calls[0].url, 'https://www.todaytix.com/?inApp=true');
  assert.equal(calls[0].proxy, null);
  assert.equal(path.dirname(calls[0].dir), base);
  assert.deepEqual(saved, ['C:\\found\\chrome.exe']);
});

test('without Chrome it is installed once, even when two buttons are pressed together', async () => {
  let there = false, installs = 0;
  const { co, calls } = chromeSetup({ find: () => (there ? 'C:\\new\\chrome.exe' : null), install: async () => { installs++; await new Promise((r) => setTimeout(r, 20)); there = true; } });
  const both = await Promise.all([co.openAccountChrome('A', 'https://www.todaytix.com/'), co.openAccountChrome('B', 'https://www.todaytix.com/')]);
  assert.equal(installs, 1);
  assert.deepEqual(both, [{ installed: true }, { installed: true }]);
  assert.equal(calls.length, 2);
});

test('opening checkout installs a missing Chrome too', async () => {
  let there = false;
  const { co, calls } = chromeSetup({ find: () => (there ? 'C:\\new\\chrome.exe' : null), install: async () => { there = true; } });
  await co.open({ url: 'https://www.todaytix.com/checkout/basket?holdId=1', accountId: 'A' });
  assert.equal(calls[0].exe, 'C:\\new\\chrome.exe');
});
