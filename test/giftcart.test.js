const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const { createCheckout } = require('../src/checkout');

test('the cart id is read from the profile history, newest first, and Firefox is closed first', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-cart-'));
  const db = new DatabaseSync(path.join(dir, 'places.sqlite'));
  db.exec('CREATE TABLE moz_places (id INTEGER PRIMARY KEY, url TEXT, last_visit_date INTEGER)');
  const ins = db.prepare('INSERT INTO moz_places (url, last_visit_date) VALUES (?, ?)');
  ins.run('https://www.todaytix.com/shows/47137', 1);
  ins.run('https://www.todaytix.com/checkout/basket?cartId=11111111-2222-3333-4444-555555555555', 2);
  ins.run('https://api.todaytix.com/api/v3/carts/bf65c985-2e82-4b81-9910-564dec503567/vouchers', 3);
  db.close();
  let closed = 0;
  const co = createCheckout({ settings: () => ({ firefoxPath: process.execPath }), defaultProfile: dir, authCookie: async () => '{}', close: async () => { closed++; }, launch: () => {} });
  const r = await co.readCartId();
  assert.equal(closed, 1);
  assert.equal(r.cartId, 'bf65c985-2e82-4b81-9910-564dec503567');
});

test('no history means a clear reason, not a crash', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-cart-'));
  const co = createCheckout({ settings: () => ({ firefoxPath: process.execPath }), defaultProfile: dir, authCookie: async () => '{}', close: async () => {}, launch: () => {} });
  const r = await co.readCartId();
  assert.equal(r.cartId, null);
  assert.match(r.reason, /Open TodayTix first/);
});
