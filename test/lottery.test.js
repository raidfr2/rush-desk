const test = require('node:test'), assert = require('node:assert/strict');
const { lotteryWon, showPageOf } = require('../src/tt');
const { createLottery } = require('../src/lottery');
const { openStore } = require('../src/store');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');

test('pending and losing entries are not wins; a win status or a claim time is', () => {
  assert.equal(lotteryWon({ status: 'LOTTERY_PENDING' }), false);
  assert.equal(lotteryWon({ status: 'LOTTERY_LOSER' }), false);
  assert.equal(lotteryWon({ status: 'LOTTERY_WINNER' }), true);
  assert.equal(lotteryWon({ status: 'LOTTERY_SELECTED' }), true);
  assert.equal(lotteryWon({ status: 'LOTTERY_PENDING', claimExpirationTime: new Date(Date.now() + 3600e3).toISOString() }), true);
  assert.equal(lotteryWon({ status: 'LOTTERY_EXPIRED', claimExpirationTime: '2020-01-01T00:00:00Z' }), false);
  assert.equal(lotteryWon({ status: 'LOTTERY_EXPIRED', claimExpirationTime: new Date(Date.now() + 3600e3).toISOString() }), false);
});

test('the show page link keeps only TodayTix https addresses, without the share part', () => {
  assert.equal(showPageOf({ shareConfig: { facebook: { url: 'https://www.todaytix.com/x/nyc/shows/13709?share=enter' } } }), 'https://www.todaytix.com/x/nyc/shows/13709');
  assert.equal(showPageOf({ shareConfig: { facebook: { url: 'https://evil.example/x' } } }), '');
  assert.equal(showPageOf({}), '');
});

test('a win is found once, kept until dismissed, and survives a restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-lottery-'));
  const store = openStore(dir);
  const logs = [];
  let found = [{ id: '5', status: 'LOTTERY_WINNER', won: true, show: 'Hamilton', at: 1, numSeats: 2, notifyTo: 2, pageUrl: 'https://www.todaytix.com/x/nyc/shows/1', accountId: 'a1', email: 'me@x.com' }];
  const pool = { lotteryWins: async () => ({ wins: found, errors: [] }) };
  const lottery = createLottery({ store, pool, log: (t, x) => logs.push(x), now: () => 100 });
  await lottery.check();
  await lottery.check();
  assert.equal(lottery.list().length, 1);
  assert.equal(logs.length, 1);
  assert.equal(lottery.get('a1:5').show, 'Hamilton');
  found = [];   // TodayTix no longer lists it: the win stays until dismissed
  await lottery.check();
  assert.equal(lottery.list().length, 1);
  assert.equal(openStore(dir).state.wins['a1:5'].show, 'Hamilton');   // saved
  lottery.dismiss('a1:5');
  assert.equal(lottery.list().length, 0);
});
