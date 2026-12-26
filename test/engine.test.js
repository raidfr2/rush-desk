const test = require('node:test'), assert = require('node:assert/strict');
const { createEngine, HoldError } = require('../src/engine');
const { clean } = require('../src/settings');

// A stand-in for TodayTix: scripted answers, and a record of every call. The engine itself is real.
function setup(opts = {}) {
  const { want = 2, win = {}, answers = [], settings = {}, armed = true, accounts = [{ id: 'a1', email: 'a@b.c' }] } = opts;
  let t = 1_000_000_000_000;
  const calls = { hold: [], account: [], unlock: [], windows: 0, opened: [], trashed: [] };
  const window = { showtimeId: 'w1', date: '2026-12-02', time: '19:00', opensAt: t / 1000 - 10, closesAt: t / 1000 + 3600, seats: 8, minTickets: 1, maxTickets: 2, ...win };
  const api = {
    loggedIn: () => true,
    hasAccounts: () => accounts.length > 0,
    activeAccounts: () => accounts.map((a) => ({ id: a.id, email: a.email, name: '' })),
    windows: async () => { calls.windows++; return [{ ...window }]; },
    hold: async (id, n, accountId) => {
      calls.hold.push(n); calls.account.push(accountId);
      const a = answers.shift(); if (a) throw new HoldError(a, a + ' error');
      const acc = accounts.find((x) => x.id === accountId);
      return { holdId: 'h-' + accountId, expiresAt: t + 290e3, url: 'u', accountId, email: acc && acc.email };
    },
    unlock: async (id) => { calls.unlock.push(id); },
    trash: (id, why) => { calls.trashed.push([id, why]); const i = accounts.findIndex((x) => x.id === id); if (i >= 0) accounts.splice(i, 1); return true; },
  };
  const store = { plan: { armed, shows: { s1: { name: 'Show', cells: { '19:00': want } } } }, state: { done: {}, fails: {}, holds: {}, carts: {} }, save() {} };
  const s = clean(settings);
  const engine = createEngine({ api, store, checkout: async (h) => { calls.opened.push(h.holdId); }, settings: () => s, now: () => t, log: () => {}, deviceActive: opts.deviceActive });
  return { engine, api, store, calls, window, advance: (ms) => { t += ms; }, now: () => t };
}

test('places exactly the chosen number and opens checkout', async () => {
  const { engine, store, calls } = setup();
  await engine.tick();
  assert.deepEqual(calls.hold, [2]); assert.deepEqual(calls.opened, ['h-a1']);
  assert.equal(store.state.holds.a1.seats, 2); assert.equal(store.state.done.a1.w1, true);
});
test('a failed 2-seat hold never falls back to 1 seat', async () => {
  const { engine, calls } = setup({ answers: ['seats'] });
  await engine.tick();
  assert.deepEqual(calls.hold, [2]);
});
test('"any" steps down until a size works', async () => {
  const { engine, store, calls } = setup({ want: 'any', answers: ['seats'] });
  await engine.tick();
  assert.deepEqual(calls.hold, [2, 1]); assert.equal(store.state.holds.a1.seats, 1);
});
test('places nothing new while a hold is waiting for checkout', async () => {
  const { engine, store, calls, advance } = setup();
  await engine.tick(); store.state.done = {}; advance(60e3);
  await engine.tick();
  assert.equal(calls.hold.length, 1);
});
test('carries on after you press finished, after the configured pause', async () => {
  const { engine, store, calls, advance } = setup({ settings: { afterHoldMs: 5000 } });
  await engine.tick(); store.state.done = {};
  await engine.finishHold();
  assert.equal(await engine.tick(), 5000); assert.equal(calls.hold.length, 1);
  advance(5001); await engine.tick();
  assert.equal(calls.hold.length, 2);
});
test('starts only inside the head start, and wakes exactly when it begins', async () => {
  const a = setup({ win: { opensAt: 1_000_000_000 + 124 }, settings: { leadSeconds: 120, idleMs: 60000 } });
  assert.equal(await a.engine.tick(), 4000); assert.equal(a.calls.hold.length, 0);
  a.advance(4000); await a.engine.tick();
  assert.equal(a.calls.hold.length, 1);
});
test('failures before opening use the early wait and are not counted', async () => {
  const { engine, store } = setup({ win: { opensAt: 1_000_000_000 + 30 }, answers: ['refused', 'refused'], settings: { retryEarlyMs: 2000 } });
  assert.equal(await engine.tick(), 2000);
  assert.equal(store.state.fails.a1?.w1 || 0, 0);
});
test('seats in other carts use the busy wait and are not counted', async () => {
  const { engine, store, calls } = setup({ answers: ['busy'], settings: { retryBusyMs: 3000 } });
  assert.equal(await engine.tick(), 3000);
  assert.equal(store.state.fails.a1?.w1 || 0, 0); assert.equal(calls.unlock.length, 0);
});
test('unlocks once on a refusal, then counts failures and gives up at the limit', async () => {
  const { engine, store, calls, advance } = setup({ answers: Array(10).fill('refused'), settings: { maxFails: 2 } });
  await engine.tick(); advance(2000); await engine.tick(); advance(2000); await engine.tick();
  assert.deepEqual(calls.unlock, ['s1']); assert.equal(store.state.fails.a1.w1, 2);
  assert.equal(calls.hold.length, 3);   // 2 on the first pass (before and after unlocking), 1 on the second, none after giving up
});
test('sold out stops that performance at once', async () => {
  const { engine, calls } = setup({ answers: ['terminal'] });
  await engine.tick(); await engine.tick();
  assert.equal(calls.hold.length, 1);
});
test('"too many requests" rests everything for the configured time', async () => {
  const { engine, calls, advance } = setup({ answers: ['rate'], settings: { rateLimitMs: 40000 } });
  assert.equal(await engine.tick(), 40000);
  advance(1000); assert.equal(await engine.tick(), 39000); assert.equal(calls.hold.length, 1);
});
test('does nothing while the plan is off', async () => {
  const { engine, calls } = setup({ armed: false });
  await engine.tick(); assert.equal(calls.windows, 0);
});
test('a manual hold is refused while every account already holds', async () => {
  const { engine, window } = setup();
  await engine.tick();
  await assert.rejects(engine.holdNow({ showId: 's1', name: 'Show', window, want: 1 }), /already has a hold/i);
});

test('editing the plan does not cut short a "too many requests" rest', async () => {
  const { engine, calls, advance } = setup({ answers: ['rate'], settings: { rateLimitMs: 40000 } });
  await engine.tick();
  engine.forget();
  advance(1000);
  assert.equal(await engine.tick(), 39000);
  assert.equal(calls.hold.length, 1);
});

test('holds one cart on each active account at the same time', async () => {
  const { engine, store, calls } = setup({ accounts: [{ id: 'a1', email: 'one@x.io' }, { id: 'a2', email: 'two@x.io' }] });
  await engine.tick();
  assert.deepEqual(calls.hold, [2, 2]);
  assert.deepEqual(calls.account, ['a1', 'a2']);
  assert.deepEqual(Object.keys(store.state.holds).sort(), ['a1', 'a2']);
  assert.deepEqual(calls.opened, ['h-a1', 'h-a2']);
  assert.equal(store.state.done.a1.w1, true);
  assert.equal(store.state.done.a2.w1, true);
});
test('keeps trying on the other account while one account holds', async () => {
  const a = setup({ accounts: [{ id: 'a1', email: 'one@x.io' }, { id: 'a2', email: 'two@x.io' }] });
  a.store.state.holds.a1 = { holdId: 'h-a1', expiresAt: a.now() + 290e3, seats: 2, accountId: 'a1', email: 'one@x.io' };
  await a.engine.tick();
  assert.deepEqual(a.calls.hold, [2]);
  assert.deepEqual(a.calls.account, ['a2']);
  assert.equal(a.store.state.holds.a2.holdId, 'h-a2');
});

test('another device being the chosen one pauses this one and leaves the plan alone', async () => {
  const { engine, calls } = setup({ deviceActive: () => false });
  await engine.tick();
  assert.equal(calls.hold.length, 0);
  assert.match(engine.state().headline, /device/i);
});
test('with nobody chosen as the active device, the bot runs as before', async () => {
  const { engine, calls } = setup({ deviceActive: () => true });
  await engine.tick();
  assert.deepEqual(calls.hold, [2]);
});
test('every show is asked at the same moment, none waits for another', async () => {
  const accounts = [{ id: 'a1', email: '1@b.c' }, { id: 'a2', email: '2@b.c' }];
  const { engine, store, calls } = setup({ want: 1, accounts });
  store.plan.shows.s2 = { name: 'Other', cells: { '19:00': 1 } };
  await engine.tick();
  assert.equal(calls.hold.length, 2);
  assert.equal(new Set(calls.account).size, 2);   // two shows, two different accounts, no account used twice
});
test('"Hold now" picks a random free account, and moves on when one already took rush', async () => {
  const accounts = [1, 2, 3, 4, 5].map((n) => ({ id: 'a' + n, email: n + '@b.c' }));
  const used = new Set();
  for (let i = 0; i < 40; i++) { const t = setup({ want: 1, accounts }); await t.engine.holdNow({ showId: 's1', name: 'Show', window: t.window, want: 1 }); used.add(t.calls.account[0]); }
  assert.ok(used.size > 1, 'always the same account: ' + [...used]);
  const t = setup({ want: 1, accounts, answers: ['terminal', 'terminal'] });
  const hold = await t.engine.holdNow({ showId: 's1', name: 'Show', window: t.window, want: 1 });
  assert.equal(t.calls.account.length, 3);                    // two accounts refused, the third landed
  assert.equal(new Set(t.calls.account).size, 3);             // never the same account twice
  assert.ok(hold.holdId);
});
test('every free account sends at once, whatever an old saved Priority says', async () => {
  const accounts = [1, 2, 3, 4, 5].map((n) => ({ id: 'a' + n, email: n + '@b.c' }));
  const t = setup({ want: 1, accounts });
  t.store.plan.shows.s1.multiplier = 1;
  await t.engine.tick();
  assert.equal(new Set(t.calls.account).size, 5);
});
test('"stop when no seats left" sends no hold to a sold-out showtime, and still tries an unknown seat count', async () => {
  const out = setup({ win: { seats: 0 } });
  out.store.plan.shows.s1.stopNoSeats = true;
  await out.engine.tick();
  assert.equal(out.calls.hold.length, 0);
  const off = setup({ win: { seats: 0 } });   // the option is off: tried as before
  await off.engine.tick();
  assert.equal(off.calls.hold.length, 1);
  const unknown = setup({ win: { seats: null } });
  unknown.store.plan.shows.s1.stopNoSeats = true;
  await unknown.engine.tick();
  assert.equal(unknown.calls.hold.length, 1);
});
test('with no account set to Rush nothing is read or held', async () => {
  const { engine, calls } = setup({ accounts: [] });
  await engine.tick();
  assert.equal(calls.windows, 0);
  assert.equal(calls.hold.length, 0);
  assert.equal(engine.state().headline, 'No account set to Rush');
});
test('seats in other carts: no retry while no tickets are left, and it tries again when one is back', async () => {
  const t = setup({ win: { seats: 0 }, answers: ['busy'] });
  await t.engine.tick();
  assert.equal(t.calls.hold.length, 1);   // the first try is made as before
  t.advance(2000); await t.engine.tick();
  t.advance(2000); await t.engine.tick();
  assert.equal(t.calls.hold.length, 1);
  t.window.seats = 2;
  t.advance(2000); await t.engine.tick();
  assert.equal(t.calls.hold.length, 2);
});
test('seats in other carts with tickets left is retried; with none left nobody asks again', async () => {
  const left = setup({ answers: ['busy'] });
  await left.engine.tick(); left.advance(2000); await left.engine.tick();
  assert.equal(left.calls.hold.length, 2);
  const accounts = [1, 2, 3].map((n) => ({ id: 'a' + n, email: n + '@b.c' }));
  const none = setup({ want: 1, accounts, win: { seats: 0 }, answers: ['busy', 'busy', 'busy'] });
  await none.engine.tick();
  none.advance(2000); await none.engine.tick();
  assert.equal(none.calls.hold.length, 3);   // one each at the same moment, then nobody asks again
});

test('an account TodayTix cannot process is moved to the trash and the next account takes the cart', async () => {
  const accounts = [{ id: 'bad', email: 'bad@b.c' }, { id: 'good', email: 'good@b.c' }];
  const { engine, store, calls } = setup({ want: 1, accounts: [...accounts], answers: ['trash'] });
  await engine.tick();
  assert.deepEqual(calls.trashed.map((x) => x[0]), [calls.account[0]]);   // the account that was refused is trashed, once
  await engine.tick();
  assert.equal(calls.trashed.length, 1);
  assert.equal(Object.keys(store.state.holds).length, 1);                  // the other account still holds a cart
  assert.notEqual(Object.keys(store.state.holds)[0], calls.trashed[0][0]);
});

test('Carts limits saved in the plan are not enforced: every free account is asked', async () => {
  const accounts = [1, 2, 3].map((n) => ({ id: 'a' + n, email: n + '@b.c' }));
  const t = setup({ want: 1, accounts });
  t.store.plan.shows.s1.carts = 1; t.store.plan.shows.s1.cartTimes = { '19:00': 1 };
  await t.engine.tick();
  assert.equal(t.calls.hold.length, 3);
});

const three = () => [1, 2, 3].map((n) => ({ id: 'a' + n, email: n + '@b.c' }));

test('an account that is still waiting for a reply does not hold back the others', async () => {
  const asked = { a1: 0, a2: 0 };
  const api = {
    loggedIn: () => true,
    activeAccounts: () => [{ id: 'a1' }, { id: 'a2' }],
    windows: async () => [{ showtimeId: 'w1', date: '2026-12-02', time: '19:00', opensAt: Date.now() / 1000 - 10, seats: 8, minTickets: 1, maxTickets: 2 }],
    hold: async (id, n, accountId) => { asked[accountId]++; if (accountId === 'a1') return new Promise(() => {}); throw new HoldError('busy', 'busy'); },
  };
  const store = { plan: { armed: true, shows: { s1: { name: 'Show', cells: { '19:00': 1 } } } }, state: {}, save() {} };
  const s = clean({ retryBusyMs: 100, idleMs: 60000 });
  const engine = createEngine({ api, store, checkout: async () => {}, settings: () => s, log: () => {} });
  engine.start();
  await new Promise((r) => setTimeout(r, 700));
  engine.stop();
  assert.equal(asked.a1, 1);
  assert.ok(asked.a2 >= 3, 'the other account was asked only ' + asked.a2 + ' time(s)');
});
test('each account waits its own time: a connection error on one is not retried at the other\'s pace', async () => {
  const t = setup({ want: 1, accounts: three().slice(0, 2), win: { opensAt: 1_000_000_000 + 30 }, answers: ['net', 'refused', 'refused'], settings: { errorBackoffMs: 5000, retryEarlyMs: 1000, autoUnlock: false } });
  assert.equal(await t.engine.tick(), 1000);
  t.advance(1000); await t.engine.tick();
  assert.deepEqual(t.calls.account, ['a1', 'a2', 'a2']);
});
test('one account takes several open shows in turn', async () => {
  const t = setup({ want: 1, answers: ['busy', 'busy', 'busy'] });
  const asked = [];
  t.store.plan.shows.s2 = { name: 'Other', cells: { '19:00': 1 } };
  t.api.windows = async (showId) => [{ ...t.window, showtimeId: 'w-' + showId }];
  const hold = t.api.hold;
  t.api.hold = async (id, n, accountId) => { asked.push(id); return hold(id, n, accountId); };
  for (let i = 0; i < 3; i++) { await t.engine.tick(); t.advance(2000); }
  assert.deepEqual(asked, ['w-s1', 'w-s2', 'w-s1']);
});
