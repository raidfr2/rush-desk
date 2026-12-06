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

test('opening checkout closes the profile window, writes the login, then opens the link in that profile', async () => {
  const dir = profile(), steps = [];
  const url = 'https://www.todaytix.com/checkout/basket?holdId=1';
  const co = createCheckout({ settings: () => ({ firefoxPath: process.execPath, profileDir: dir }), defaultProfile: 'unused', authCookie: async () => 'COOKIE',
    close: async (p) => steps.push(['close', p]), launch: (exe, args) => steps.push(['launch', args]) });
  await co.open({ url });
  assert.deepEqual(steps, [['close', dir], ['launch', ['-profile', dir, '-new-window', url]]]);
  assert.equal(rows(dir)[0].value, 'COOKIE');
});

test('says plainly when Firefox is not where the settings point', async () => {
  const co = createCheckout({ settings: () => ({ firefoxPath: 'Z:\\nope\\firefox.exe', profileDir: '' }), defaultProfile: profile(), authCookie: async () => 'c', close: async () => {}, launch: () => {} });
  await assert.rejects(co.open({ url: 'x' }), /Firefox was not found/);
});
