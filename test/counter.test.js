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
  return { c, dir, at: (ms) => { t = ms; }, client };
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

test('tick scans only when on and the interval has passed; settings are kept within bounds', async () => {
  const { c, at, client } = setup([{ id: '1', name: 'Abba' }], {});
  let n = 0; const shows = client.shows; client.shows = async () => { n++; return shows(); };
  await c.tick(); assert.equal(n, 1);
  at(T0 + 60e3); await c.tick(); assert.equal(n, 1);
  at(T0 + 6 * 60e3); await c.tick(); assert.equal(n, 2);
  c.set({ enabled: false }); at(T0 + 3600e3); await c.tick(); assert.equal(n, 2);
  c.set({ intervalMin: 999 }); assert.equal(c.snapshot().intervalMin, 120);
  c.set({ intervalMin: 0 }); assert.equal(c.snapshot().intervalMin, 5);
});
