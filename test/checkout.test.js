const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { createCheckout } = require('../src/checkout');

const setup = (over = {}) => {
  const watch = async () => ({ closed: () => false, close: () => {} });
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-base-'));
  const calls = [], saved = [];
  const co = createCheckout({ settings: () => ({ chromePath: 'Z:\\old\\chrome.exe', giftRandomProxy: false }), dataDir: base, authCookie: async (id) => 'COOKIE-' + id,
    chrome: async (o) => { calls.push(o); return { port: 1000 + calls.length }; }, find: () => 'C:\\found\\chrome.exe', install: async () => { throw new Error('must not install'); }, fixPath: (p) => saved.push(p), watch, ...over });
  return { co, calls, saved, base };
};

test('opening checkout starts Chrome on a new empty profile for the account that got the hold', async () => {
  const { co, calls, base } = setup();
  const url = 'https://www.todaytix.com/checkout/basket?holdId=1';
  await co.open({ url, accountId: 'A' });
  await co.open({ url, accountId: 'B' });
  assert.deepEqual(calls.map((c) => c.cookie), ['COOKIE-A', 'COOKIE-B']);
  assert.notEqual(calls[0].dir, calls[1].dir);
  for (const c of calls) { assert.equal(c.url, url + '&inApp=true'); assert.equal(path.dirname(c.dir), base); }
});

test('the Login page button opens a new Chrome signed in as that account, and the wrong saved path is corrected', async () => {
  const { co, calls, saved, base } = setup();
  assert.deepEqual(await co.openAccountChrome('A', 'https://www.todaytix.com/'), { installed: false });
  assert.equal(calls[0].exe, 'C:\\found\\chrome.exe');
  assert.equal(calls[0].webLogin, 'COOKIE-A', 'the website is signed in, not just the app checkout');
  assert.equal(calls[0].cookie, null);
  assert.equal(calls[0].url, 'https://www.todaytix.com/', 'the normal address: inApp would hide the header and account menu');
  assert.equal(calls[0].proxy, null);
  assert.equal(path.dirname(calls[0].dir), base);
  assert.deepEqual(saved, ['C:\\found\\chrome.exe']);
});

test('gift card codes go to the window opened for the basket, on the account it is signed in as', async () => {
  const sent = [], watched = [];
  let shut = false;
  const { co } = setup({ watch: async (port) => { watched.push(port); return { closed: () => shut, close: () => {}, voucher: async (code, email) => { sent.push([code, email]); return { ok: true }; } }; } });
  await assert.rejects(co.checkVoucher('A', 'CODE1', 'a@b.c'), /Open TodayTix/);       // nothing opened yet
  await co.openAccount('A', 'https://www.todaytix.com/');
  await co.openAccountChrome('B', 'https://www.todaytix.com/');        // another window must not take its place
  assert.deepEqual(await co.checkVoucher('A', 'CODE1', 'a@b.c'), { ok: true });
  assert.deepEqual([watched, sent], [[1001], [['CODE1', 'a@b.c']]]);
  await assert.rejects(co.checkVoucher('B', 'CODE1', 'b@b.c'), /another account/);
  shut = true;
  await assert.rejects(co.checkVoucher('A', 'CODE1', 'a@b.c'), /Open TodayTix/);
});

test('checking a proxy opens a new Chrome through it with nobody signed in', async () => {
  const { co, calls } = setup({ authCookie: async () => { throw new Error('must not sign in'); } });
  await co.visitWith({ scheme: 'http', host: '1.2.3.4', port: 8080 }, 'https://www.todaytix.com/');
  assert.equal(calls[0].cookie, null);
  assert.equal(calls[0].url, 'https://www.todaytix.com/');
  assert.equal(calls[0].proxy.host, '1.2.3.4');
});

test('without Chrome it is installed once, even when two buttons are pressed together', async () => {
  let there = false, installs = 0;
  const { co, calls } = setup({ find: () => (there ? 'C:\\new\\chrome.exe' : null), install: async () => { installs++; await new Promise((r) => setTimeout(r, 20)); there = true; } });
  const both = await Promise.all([co.openAccountChrome('A', 'https://www.todaytix.com/'), co.openAccountChrome('B', 'https://www.todaytix.com/')]);
  assert.equal(installs, 1);
  assert.deepEqual(both, [{ installed: true }, { installed: true }]);
  assert.equal(calls.length, 2);
});

test('opening checkout installs a missing Chrome too', async () => {
  let there = false;
  const { co, calls } = setup({ find: () => (there ? 'C:\\new\\chrome.exe' : null), install: async () => { there = true; } });
  await co.open({ url: 'https://www.todaytix.com/checkout/basket?holdId=1', accountId: 'A' });
  assert.equal(calls[0].exe, 'C:\\new\\chrome.exe');
});

test('the gift card window is signed in to the website with a login that has time left on it', async () => {
  const asked = [];
  const { co, calls } = setup({ authCookie: async (id, minLife) => { asked.push([id, minLife]); return 'COOKIE-' + id; } });
  await co.openAccount('A', 'https://www.todaytix.com/');
  assert.equal(calls[0].webLogin, 'COOKIE-A');
  assert.equal(calls[0].url, 'https://www.todaytix.com/');
  assert.deepEqual(asked, [['A', 30 * 60e3]]);
});
