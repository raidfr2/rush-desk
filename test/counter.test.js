const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { createCounter, dayOf } = require('../src/counter');

const T0 = Date.parse('2026-12-06T12:00:00');   // local noon
const sec = (ms) => Math.floor(ms / 1000);
function setup(shows, windows, lottery = [], lotteryWins = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-counter-'));
  let t = T0;
  const client = { shows: async () => shows, lottery: async () => lottery, windows: async (id) => windows[id] || [], lotteryAll: async (id) => lotteryWins[id] || [] };
  const c = createCounter({ dir, client, settings: () => ({ city: '1' }), now: () => t });
  return { c, dir, at: (ms) => { t = ms; }, set t(ms) { t = ms; }, get t() { return t; }, client };
}
const win = (id, opensMs, seats, extra = {}) => ({ showtimeId: id, date: dayOf(opensMs), time: '19:00:00', opensAt: sec(opensMs), closesAt: sec(opensMs + 36e5), price: 10, seats, ...extra });

test('tickets are counted on the day their window opens, per show, and a show not yet open is only expected', async () => {
  const { c } = setup([{ id: '1', name: 'Abba' }, { id: '2', name: 'Zed' }], {
    1: [win('a', T0 - 36e5, 6), win('b', T0 + 36e5, 4)],     // one opened an hour ago, one opens in an hour
    2: [win('c', T0 - 864e5 - 36e5, 10)],                    // opened yesterday
  });
  await c.scan();
  const s = c.snapshot();
  assert.equal(s.today.tickets, 6);
  assert.equal(s.today.windows, 1);
  assert.equal(s.today.upcoming, 4);
  assert.deepEqual(s.today.shows.map((x) => [x.name, x.tickets]), [['Abba', 6]]);
  assert.equal(s.history.length, 1);
  assert.deepEqual([s.history[0].day, s.history[0].tickets, s.history[0].shows[0].name], [dayOf(T0 - 864e5), 10, 'Zed']);
});

test('a window keeps the biggest stock seen, so selling out does not shrink the drop', async () => {
  const wins = { 1: [win('a', T0 - 36e5, 8)] };
  const { c, at } = setup([{ id: '1', name: 'Abba' }], wins);
  await c.scan();
  wins[1] = [win('a', T0 - 36e5, 2)];
  at(T0 + 6e5);
  await c.scan();
  assert.equal(c.snapshot().today.tickets, 8);
  assert.equal(c.snapshot().today.windows, 1);
});

test('lottery windows are counted as windows per show', async () => {
  const { c } = setup([], {}, [{ id: '9', name: 'Lotto' }], { 9: [win('l1', T0 - 36e5, 0), win('l2', T0 - 72e5, 0)] });
  await c.scan();
  const s = c.snapshot();
  assert.equal(s.today.lottery, 2);
  assert.equal(s.today.tickets, 0);
  assert.equal(s.today.shows[0].lottery, 2);
});

test('history survives a restart, and a failing show does not stop the scan', async () => {
  const s = setup([{ id: '1', name: 'Abba' }, { id: '2', name: 'Bad' }], { 1: [win('a', T0 - 36e5, 5)] });
  s.client.windows = async (id) => { if (id === '2') throw new Error('boom'); return [win('a', T0 - 36e5, 5)]; };
  await s.c.scan();
  assert.match(s.c.snapshot().lastError, /1 show could not be read/);
  const again = createCounter({ dir: s.dir, client: s.client, settings: () => ({ city: '1' }), now: () => T0 });
  assert.equal(again.snapshot().today.tickets, 5);
});

test('old windows are folded into daily totals instead of being lost', async () => {
  const s = setup([{ id: '1', name: 'Abba' }], { 1: [win('old', T0 - 200 * 864e5, 7)] });
  await s.c.scan();
  const snap = s.c.snapshot();
  assert.equal(snap.history[0].tickets, 7);
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.dir, 'counter.json'), 'utf8')).windows['rush:old'], undefined);
});

// 10 December 2026: 09:00 in New York is 14:00 UTC, which is 15:00 in Algiers.
const utc = (text) => Date.parse(`2026-12-${text}:00Z`);
function ticking(windows = {}, city = '1') {
  const s = setup([{ id: '1', name: 'Abba' }], windows);
  let n = 0; const shows = s.client.shows; s.client.shows = async () => { n++; return shows(); };
  const c = createCounter({ dir: s.dir, client: s.client, settings: () => ({ city }), now: () => s.t });
  s.t = 0;
  return { ...s, c, scans: () => n, go: async (when) => { s.t = utc(when); await c.tick(); return n; } };
}

test('it counts once a day, as rush opens in the show city, whatever the clock of the PC says', async () => {
  const s = ticking();
  assert.equal(await s.go('10T08:00'), 1);   // first start: catches up
  assert.equal(await s.go('10T13:00'), 1);
  assert.equal(await s.go('10T13:58'), 1);
  assert.equal(await s.go('10T13:59'), 2);   // one minute before 09:00 New York
  assert.equal(await s.go('10T20:00'), 2);
  assert.equal(await s.go('11T13:59'), 3);
});

test('a show that opens at another time gets its own count then', async () => {
  const s = ticking({ 1: [win('noon', utc('10T17:00'), 4)] });   // 12:00 New York
  await s.go('10T14:00');
  assert.equal(await s.go('10T16:00'), 1);
  assert.equal(await s.go('10T16:59'), 2);
});

test('opened after rush already started, it counts at once, and only once', async () => {
  const s = ticking();
  await s.go('09T20:00');
  assert.equal(await s.go('10T18:00'), 2);
  assert.equal(await s.go('10T18:01'), 2);
});

test('a count that failed is tried again five minutes later, and nothing is counted while paused', async () => {
  const s = ticking();
  const good = s.client.shows; let down = true;
  s.client.shows = async () => { if (down) { down = false; throw new Error('offline'); } return good(); };
  await s.go('10T14:00');
  assert.match(s.c.snapshot().lastError, /offline/);
  assert.equal(await s.go('10T14:02'), 0);
  assert.equal(await s.go('10T14:05'), 1);
  s.c.set({ enabled: false });
  assert.equal(await s.go('11T14:00'), 1);
});

test('the page is told when the next count is', async () => {
  const s = ticking();
  await s.go('10T14:00');
  assert.equal(s.c.snapshot().nextScan, utc('11T13:59'));
});

test('with no account set for one kind, the other is still counted', async () => {
  const none = () => Promise.reject(Object.assign(new Error('No active account is set to Lottery'), { noAccount: true }));
  const { c, client } = setup([{ id: '1', name: 'Six' }], {});
  client.lottery = none;
  await c.scan();
  assert.equal(c.snapshot().lastError, '');
});
