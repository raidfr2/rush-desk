const test = require('node:test'), assert = require('node:assert/strict');
const { createPool } = require('../src/pool');

function acc(over = {}) {
  return {
    id: 'a', email: 'a@b.c', name: '', accessToken: 'tok', refreshToken: 'ref', customerId: 'cus',
    expiresAt: Date.now() + 3600e3, active: true, ...over,
  };
}

function setup(accounts, { fetch } = {}) {
  const store = { accounts, save() {} };
  const seen = [];
  const net = fetch || (async (url, o = {}) => {
    const u = new URL(url);
    seen.push({ method: o.method || 'GET', path: u.pathname, authorization: o.headers && o.headers.Authorization });
    return { status: 201, text: async () => JSON.stringify({ data: { id: 'h1', expiresAt: Math.floor(Date.now() / 1000) + 300 } }) };
  });
  const pool = createPool({ store, settings: () => ({ requestTimeoutMs: 5000 }), fetch: net });
  return { pool, store, seen };
}

test('inactive accounts are never used, and every hold names the account it used', async () => {
  const on = acc({ id: 'on', accessToken: 'TOK-ON' });
  const off = acc({ id: 'off', accessToken: 'TOK-OFF', active: false });
  const { pool, seen } = setup([on, off]);
  assert.equal(pool.loggedIn(), true);
  for (let i = 0; i < 10; i++) {
    const h = await pool.hold('99', 2);
    assert.equal(h.accountId, 'on');
  }
  assert.ok(seen.every((r) => r.authorization === 'Bearer TOK-ON'));
});

test('no active account means no requests are sent', async () => {
  const { pool } = setup([acc({ id: 'off', active: false })]);
  assert.equal(pool.loggedIn(), false);
  await assert.rejects(pool.hold('99', 2), (e) => e.kind === 'terminal');
});

test('activeAccounts lists only signed-in active accounts, without tokens', async () => {
  const { pool } = setup([acc({ id: 'on', email: 'on@x.io' }), acc({ id: 'off', active: false }), acc({ id: 'nologin', accessToken: '', customerId: '' })]);
  const list = pool.activeAccounts();
  assert.deepEqual(list.map((x) => x.id), ['on']);
  assert.ok(list.every((x) => x.accessToken === undefined && x.refreshToken === undefined));
});

test('toggling off keeps the login, removing deletes it', async () => {
  const a = acc({ id: 'a' });
  const { pool, store } = setup([a]);
  await pool.toggle('a', false);
  assert.equal(store.accounts[0].active, false);
  assert.equal(store.accounts[0].accessToken, 'tok');   // still signed in
  assert.equal(pool.loggedIn(), false);
  await pool.remove('a');
  assert.equal(store.accounts.length, 0);
});

test('authCookie reads the named account, and accounts() never exposes tokens', async () => {
  const { pool } = setup([acc({ id: 'a', accessToken: 'AAA' }), acc({ id: 'b', accessToken: 'BBB', refreshToken: 'RRR' })]);
  assert.equal(JSON.parse(await pool.authCookie('b')).access_token, 'BBB');
  const list = pool.accounts();
  assert.deepEqual(list.map((x) => x.id), ['a', 'b']);
  assert.ok(list.every((x) => x.accessToken === undefined && x.refreshToken === undefined));
});

test('logging in with the e-mailed code adds a new active account', async () => {
  const store = { accounts: [], save() {} };
  const fetch = async (url, o = {}) => {
    const key = `${o.method || 'GET'} ${new URL(url).pathname}`;
    if (key === 'POST /api/v2/login') return { status: 200, text: async () => '{}' };
    if (key === 'POST /api/v2/accessTokens') return { status: 201, text: async () => JSON.stringify({ data: { accessToken: 'A', refreshToken: 'R', expiresIn: 3600 } }) };
    if (key === 'GET /api/v2/customers/me') return { status: 200, text: async () => JSON.stringify({ data: { id: 'C1', firstName: 'Sam', lastName: 'Lee' } }) };
    return { status: 404, text: async () => '{}' };
  };
  const pool = createPool({ store, settings: () => ({ requestTimeoutMs: 5000 }), fetch });
  await pool.loginRequest(' Me@X.com ');
  await pool.loginVerify('me@x.com', '123456');
  assert.equal(store.accounts.length, 1);
  assert.equal(store.accounts[0].email, 'me@x.com');
  assert.equal(store.accounts[0].name, 'Sam Lee');
  assert.equal(store.accounts[0].active, true);
  assert.equal(pool.loggedIn(), true);
});

test('a duplicate e-mail is refused', async () => {
  const store = { accounts: [acc({ email: 'me@x.com' })], save() {} };
  const pool = createPool({ store, settings: () => ({ requestTimeoutMs: 5000 }), fetch: async () => ({ status: 200, text: async () => '{}' }) });
  await assert.rejects(pool.loginRequest('me@x.com'), /already added/);
});

test('orders come from every logged-in account, inactive ones included, and a failing account is reported', async () => {
  const accounts = [
    { id: 'a', email: 'a@x.io', accessToken: 'ta', customerId: 'ca', active: true },
    { id: 'b', email: 'b@x.io', accessToken: 'tb', customerId: 'cb', active: false },
    { id: 'c', email: 'c@x.io', accessToken: 'tc', customerId: 'cc', active: true },
  ];
  const fetch = async (url, o = {}) => {
    const tok = o.headers.Authorization;
    if (tok === 'Bearer tc') return { status: 500, text: async () => '{}' };
    const who = tok.slice(7);
    return { status: 200, text: async () => JSON.stringify({ data: [{ id: 1, status: 'CHARGED', numSeats: 1, show: { name: 'Show ' + who }, showtime: { localDate: '2026-12-05', localTime: '19:00' }, showDatetime: '2026-12-05T19:00:00-05:00' }] }) };
  };
  const pool = createPool({ store: { accounts, save() {} }, settings: () => ({ requestTimeoutMs: 5000 }), fetch });
  const { orders, errors } = await pool.orders();
  assert.deepEqual(orders.map((o) => [o.show, o.email]), [['Show ta', 'a@x.io'], ['Show tb', 'b@x.io']]);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^c@x\.io: /);
});

test('several e-mails can wait for their codes at the same time, and each logs in on its own', async () => {
  const store = { accounts: [], save() {} };
  const fetch = async (url, o = {}) => {
    const key = `${o.method || 'GET'} ${new URL(url).pathname}`;
    if (key === 'POST /api/v2/login') return { status: 200, text: async () => '{}' };
    if (key === 'POST /api/v2/accessTokens') {
      const body = JSON.parse(o.body);
      if (body.code !== '111111' && body.code !== '222222') return { status: 400, text: async () => JSON.stringify({ error: { message: 'Wrong code' } }) };
      return { status: 201, text: async () => JSON.stringify({ data: { accessToken: 'A' + body.code, refreshToken: 'R', expiresIn: 3600 } }) };
    }
    if (key === 'GET /api/v2/customers/me') return { status: 200, text: async () => JSON.stringify({ data: { id: 'C' + Math.random(), firstName: 'X', lastName: 'Y' } }) };
    return { status: 404, text: async () => '{}' };
  };
  const pool = createPool({ store, settings: () => ({ requestTimeoutMs: 5000 }), fetch });
  await pool.loginRequest('one@x.com');
  await pool.loginRequest('two@x.com');
  await assert.rejects(pool.loginVerify('one@x.com', '999999'), /Wrong code/);
  await pool.loginVerify('two@x.com', '222222');
  await pool.loginVerify('one@x.com', '111111');
  assert.deepEqual(store.accounts.map((a) => a.email).sort(), ['one@x.com', 'two@x.com']);
  await assert.rejects(pool.loginVerify('one@x.com', '111111'), /Ask for the code/);
});

test('each account enters the lottery under its own name, with its own random phone number', async () => {
  const bodies = [];
  const net = async (url, o = {}) => {
    if (String(url).includes('lotteryEntries')) bodies.push({ auth: o.headers && o.headers.Authorization, body: JSON.parse(o.body) });
    return { status: 200, text: async () => '{}' };
  };
  const { pool } = setup([acc({ id: 'a', email: 'a@b.c', name: 'Ann Lee', customerId: 'c1' }), acc({ id: 'b', email: 'b@b.c', name: 'Bo Ray', customerId: 'c2' })], { fetch: net });
  const results = await pool.enterLottery({ showtimeIds: ['1'], numSeats: 2, phone: '000', countryCode: '1', pickupName: 'Typed Name' }, undefined);
  assert.equal(results.filter((r) => r.ok).length, 2);
  const byName = Object.fromEntries(bodies.map((b) => [b.body.pickupName, b.body.phone]));
  assert.deepEqual(Object.keys(byName).sort(), ['Ann Lee', 'Bo Ray']);
  for (const phone of Object.values(byName)) assert.match(phone, /^[2-9]\d{2}[2-9]\d{2}\d{4}$/, phone);
  assert.notEqual(bodies[0].body.phone, bodies[1].body.phone);
});

test('lottery entries go one account at a time, with a wait between them from Settings', async () => {
  const stamps = [];
  const net = async (url) => { if (String(url).includes('lotteryEntries')) stamps.push(Date.now()); return { status: 200, text: async () => '{}' }; };
  const accounts = [1, 2, 3].map((i) => acc({ id: 'x' + i, email: i + '@b.c', name: 'N' + i, customerId: 'c' + i }));
  const store = { accounts, save() {} };
  const pool = createPool({ store, settings: () => ({ requestTimeoutMs: 5000, lotteryGapMinMs: 80, lotteryGapMaxMs: 120 }), fetch: net });
  const results = await pool.enterLottery({ showtimeIds: ['1'], numSeats: 2 }, undefined);
  assert.equal(results.filter((r) => r.ok).length, 3);
  assert.equal(stamps.length, 3);
  for (let i = 1; i < 3; i++) {
    const gap = stamps[i] - stamps[i - 1];
    assert.ok(gap >= 78 && gap < 400, `gap ${gap} ms`);   // within the range, with some timer slack
  }
});

test('rush requests use only rush accounts, lottery requests only lottery accounts', async () => {
  const accounts = [
    acc({ id: 'r', accessToken: 'TOK-R', customerId: 'cr', use: 'rush' }),
    acc({ id: 'l', accessToken: 'TOK-L', customerId: 'cl', use: 'lottery' }),
  ];
  const seen = [];
  const net = async (url, o = {}) => {
    seen.push({ authorization: o.headers && o.headers.Authorization });
    const data = /holds/.test(url) ? { id: 'h1' } : [];
    return { status: 200, text: async () => JSON.stringify({ data }) };
  };
  const { pool } = setup(accounts, { fetch: net });
  assert.deepEqual(pool.activeAccounts().map((a) => a.id), ['r']);
  for (let i = 0; i < 5; i++) { await pool.hold('99', 2); await pool.windows('1'); await pool.shows('1'); }
  assert.ok(seen.every((r) => r.authorization === 'Bearer TOK-R'));
  await assert.rejects(pool.hold('99', 2, 'l'), /set to Rush/);
  seen.length = 0;
  for (let i = 0; i < 5; i++) { await pool.lottery('1'); await pool.lotteryWindows('1'); }
  await pool.lotteryWins();
  const results = await pool.enterLottery({ showtimeIds: ['1'], numSeats: 2 });
  assert.equal(results.length, 1);
  assert.ok(seen.length && seen.every((r) => r.authorization === 'Bearer TOK-L'));
});

test('an account with nothing chosen does both, and the choice can be changed for many at once', async () => {
  const { pool, store } = setup([acc({ id: 'a' }), acc({ id: 'b' })]);
  assert.deepEqual(pool.accounts().map((a) => a.use), ['both', 'both']);
  await pool.setUse(['a', 'b'], 'lottery');
  assert.deepEqual(store.accounts.map((a) => a.use), ['lottery', 'lottery']);
  assert.equal(pool.activeAccounts().length, 0);
  await assert.rejects(pool.windows('1'), /set to Rush/);
  await assert.rejects(pool.setUse(['a'], 'nonsense'), /Pick Rush/);
  await assert.rejects(pool.setUse(['zz'], 'rush'), /Unknown account/);
});

test('adding an account that is on the other tab puts it on both, with no new code', async () => {
  const store = { accounts: [acc({ email: 'me@x.com', use: 'rush' })], save() {} };
  const pool = createPool({ store, settings: () => ({ requestTimeoutMs: 5000 }), fetch: async () => { throw new Error('nothing should be sent'); } });
  await assert.rejects(pool.loginRequest('me@x.com', {}, 'rush'), /already added/);
  assert.deepEqual(await pool.loginRequest('me@x.com', {}, 'lottery'), { added: true });
  assert.equal(store.accounts[0].use, 'both');
  assert.equal(store.accounts.length, 1);
  await assert.rejects(pool.loginRequest('me@x.com', {}, 'lottery'), /already added/);
});

test('TodayTix refusing to process transactions is its own kind, and a trashed account is never picked until restored', async () => {
  const say = 'TodayTix is not able to process your transaction. Please contact the Customer Experience team at support.todaytix.com for further information.';
  const fetch = async () => ({ status: 400, text: async () => JSON.stringify({ message: say }) });
  const { pool, store } = setup([acc({ id: 'x' }), acc({ id: 'y' })], { fetch });
  await assert.rejects(pool.hold('99', 2, 'x'), (e) => e.kind === 'trash' && e.message === say);
  assert.equal(pool.trash('x', say), true);
  assert.equal(pool.trash('x', say), false);                                            // already in the trash
  assert.deepEqual(pool.activeAccounts().map((a) => a.id), ['y']);
  assert.equal(pool.accounts().find((a) => a.id === 'x').trash, true);
  await assert.rejects(pool.hold('99', 2, 'x'), (e) => e.kind === 'terminal');         // not even when asked for by name
  await pool.restore('x');
  assert.deepEqual(pool.activeAccounts().map((a) => a.id).sort(), ['x', 'y']);
  assert.equal(store.accounts.find((a) => a.id === 'x').trash, undefined);
});
