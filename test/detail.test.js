const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { openStore } = require('../src/store');
const { createClient } = require('../src/tt');
const { createEngine, HoldError } = require('../src/engine');
const { clean } = require('../src/settings');

function setup({ answers = [], settings = {}, win = {}, armed = true } = {}) {
  let t = 1_000_000_000_000;
  const lines = [];
  const window = { showtimeId: 'w1', date: '2026-12-02', time: '19:00', opensAt: t / 1000 - 10, closesAt: t / 1000 + 3600, seats: 8, minTickets: 1, maxTickets: 2, ...win };
  const api = {
    loggedIn: () => true, hasAccounts: () => true, activeAccounts: () => [{ id: 'a1', email: 'a@b.c', name: '' }],
    windows: async () => [{ ...window }], unlock: async () => {},
    hold: async (id, n, accountId) => { const a = answers.shift(); if (a) throw new HoldError(a, a + ' error'); return { holdId: 'h1', expiresAt: t + 290e3, url: 'u', accountId, email: 'a@b.c' }; },
  };
  const store = { plan: { armed, shows: { s1: { name: 'Show', cells: { '19:00': 2 } } } }, state: { done: {}, fails: {}, holds: {}, carts: {} }, save() {} };
  const s = clean(settings);
  const engine = createEngine({ api, store, checkout: async () => {}, settings: () => s, now: () => t, log: () => {}, trace: (type, text) => lines.push(text) });
  return { engine, lines, now: () => t, advance: (ms) => { t += ms; }, text: () => lines.join('\n') };
}

test('a retry says what happened, how long it waits and which setting decides it', async () => {
  const a = setup({ answers: ['busy'], settings: { retryBusyMs: 3000 } });
  await a.engine.tick();
  assert.match(a.text(), /asking for 2 tickets/);
  assert.match(a.text(), /busy error.*retry in 3 s.*Retry when seats are in other carts/);
  assert.match(a.lines.at(-1), /^Waiting 3 s .*Show 19:00/);
  assert.equal(a.engine.state().next.at, a.now() + 3000);
  assert.match(a.engine.state().next.why, /Retry when seats are in other carts/);
});
test('counted failures show the count against the limit', async () => {
  const a = setup({ answers: ['refused', 'refused'], settings: { maxFails: 5, autoUnlock: true, retryOpenMs: 1500 } });
  await a.engine.tick();
  assert.match(a.text(), /unlock rush/);
  assert.match(a.text(), /failure 1 of 5.*retry in 1\.5 s.*Retry after a failure/);
});
test('a slow-down rest shows the time still left', async () => {
  const a = setup({ answers: ['rate'], settings: { rateLimitMs: 90000 } });
  await a.engine.tick();
  assert.match(a.lines.at(-1), /^Waiting 1 min 30 s .*too many requests/);
  a.advance(30000); await a.engine.tick();
  assert.match(a.lines.at(-1), /^Waiting 1 min .*too many requests/);
});
test('a window not yet due is announced once, and the wait names it', async () => {
  const a = setup({ win: { opensAt: 1_000_000_000 + 600 }, settings: { leadSeconds: 120, idleMs: 600000 } });
  await a.engine.tick(); await a.engine.tick();
  assert.equal(a.lines.filter((l) => /starts trying in 8 min/.test(l) && !l.startsWith('Waiting')).length, 1);
  assert.match(a.lines.at(-1), /^Waiting 8 min .*Show 19:00/);
});
test('an idle wait says why nothing is being tried', async () => {
  const a = setup({ armed: false, settings: { idleMs: 10000 } });
  await a.engine.tick();
  assert.match(a.lines.at(-1), /^Waiting 10 s .*plan is off.*Idle check/);
});

test('the detailed log is separate, folds repeats on screen and is written to a file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-detail-'));
  const store = openStore(dir);
  store.detail('wait', 'same', 'k'); store.detail('wait', 'same', 'k'); store.detail('try', 'other');
  assert.equal(store.logs().length, 0);
  assert.deepEqual(store.details().map((e) => [e.text, e.n]), [['other', 1], ['same', 2]]);
  assert.equal(fs.readFileSync(store.detailFile, 'utf8').trim().split('\n').length, 3);
  for (let i = 0; i < 1200; i++) store.detail('try', 'line ' + i);
  assert.equal(store.details().length, 1000);
});
test('detail logs live in a logs folder, one file per day, never trimmed; old files move in', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-roll-'));
  fs.writeFileSync(path.join(dir, 'detail.log'), 'old\n');
  const store = openStore(dir);
  store.detail('try', 'fresh');
  assert.match(path.basename(store.detailFile), /^detail-\d{4}-\d\d-\d\d\.log$/);
  assert.equal(path.dirname(store.detailFile), path.join(dir, 'logs'));
  assert.ok(fs.existsSync(path.join(dir, 'logs', 'detail-before-folder.log')));
  assert.ok(!fs.existsSync(path.join(dir, 'detail.log')));
});
test('each request is traced with its status and time, never with tokens', async () => {
  const lines = [];
  const store = { account: { accessToken: 'SECRET', customerId: 'c' }, save() {} };
  const fetch = async () => ({ status: 400, text: async () => '{"message":"Nope"}' });
  const client = createClient({ store, fetch, settings: () => clean({}), trace: (type, text) => lines.push(text) });
  await assert.rejects(client.unlock('5'));
  assert.match(lines[0], /^POST \/api\/v2\/customers\/me\/rushGrants → 400 in \d+ ms: Nope$/);
  assert.ok(!lines.join().includes('SECRET'));
});
test('a gift card code is read from the cart answer: balance when accepted, TodayTix\'s own words when refused', async () => {
  const mk = (status, json) => createClient({ store: { account: { accessToken: 'T', customerId: 'c' }, save() {} }, fetch: async () => ({ status, text: async () => JSON.stringify(json) }), settings: () => clean({}), trace: () => {} });
  const bad = await mk(400, { error: { code: 'INVALID_VOUCHER', message: 'This voucher has no remaining balance.' } }).voucher('cart', 'ABCD1234', 'a@b.c');
  assert.deepEqual([bad.ok, bad.message], [false, 'This voucher has no remaining balance.']);
  const good = await mk(201, { data: { total: { amount: 25120, currency: 'USD' }, voucher: { code: 'X', discount: { amount: 9800, currency: 'USD' }, balance: { amount: 9800, currency: 'USD' }, balanceRemaining: { amount: 0, currency: 'USD' } } } }).voucher('cart', 'ABCD1234', 'a@b.c');
  assert.equal(good.ok, true); assert.equal(good.voucher.balance.amount, 9800); assert.equal(good.voucher.left.amount, 0);
});
