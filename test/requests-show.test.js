const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const requests = require('../src/requests');

test('each request counts toward its show and its hour, and the snapshot lists them', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-req-'));
  await requests.open(dir, { now: Date.now() });
  const at = new Date(2026, 11, 15, 14, 30).getTime();   // local 14:30
  requests.add('GET', '/api/v2/shows/9/showtimes', 200, at, { id: '9', name: 'Hamilton' });
  requests.add('GET', '/api/v2/shows/9/showtimes', 200, at, { id: '9', name: 'Hamilton' });
  requests.add('POST', '/api/v2/holds', 201, at, { id: '4', name: 'Wicked' });
  requests.add('GET', '/api/v2/orders', 200, at);   // no show
  const snap = requests.snapshot(at);
  const byId = Object.fromEntries(snap.shows.map((s) => [s.id, s]));
  assert.equal(byId['9'].name, 'Hamilton');
  assert.equal(byId['9'].today, 2);
  assert.equal(byId['4'].total, 1);
  assert.equal(snap.shows.length, 2);   // the order with no show is not listed as a show
  assert.equal(snap.hours[14], 4);
  assert.equal(snap.hours.reduce((a, b) => a + b, 0), 4);
  requests.flush();
});
