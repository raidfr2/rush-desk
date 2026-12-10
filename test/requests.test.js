'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const requests = require('../src/requests');
const { createClient } = require('../src/tt');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rd-req-'));
const line = (at, text) => `${at} ${text}\n`;
const NOON = '2026-12-08T12:00:00.000Z', NEXT = '2026-12-09T12:00:00.000Z';

function logs() {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'logs'));
  fs.writeFileSync(path.join(dir, 'logs', 'detail-2026-12-08.log'),
    line(NOON, '[info] Bot started') +   // real logs begin with lines that are not requests
    line(NOON, '[net] POST /api/v2/holds → 409 in 580 ms: Sorry') +
    line(NOON, '[net] GET /api/v2/orders → 200 in 1 s') +
    line(NOON, '[proxy] using 1.2.3.4:5 (http)') +
    line(NOON, '[wait] Waiting 1 min') +
    '  some mail text GET /api/v2/orders → 200\n');
  fs.writeFileSync(path.join(dir, 'logs', 'detail-2026-12-09.log'),
    line(NEXT, '[net] GET /api/v2/shows/127/showtimes/with_rush_availability → 200 in 534 ms') +
    line(NEXT, '[net] POST /api/v2/holds → 429 in 80 ms: slow down') +
    line(NEXT, '[error] POST /oauth/v1/token → no answer after 10 s: timeout'));
  fs.writeFileSync(path.join(dir, 'detail.log'), line(NEXT, '[net] GET /api/v2/shows → 200 in 5 ms'));   // left behind by an older version
  return dir;
}

test('the first start counts the requests already in the logs', async () => {
  await requests.open(logs(), { now: Date.parse('2026-12-10T00:00:00Z') });
  const s = requests.snapshot(Date.parse(NEXT));
  assert.strictEqual(s.total.total, 6);
  assert.deepStrictEqual(s.days.map((d) => [d.day, d.total]), [['2026-12-09', 4], ['2026-12-08', 2]]);
  assert.deepStrictEqual(s.total, { total: 6, holds: 2, orders: 1, showtimes: 1, login: 1, other: 1, limited: 1, failed: 1 });
  assert.strictEqual(s.today.total, 4);
});

test('later starts use the saved numbers and do not read the logs again', async () => {
  const dir = logs(), now = Date.parse('2026-12-10T00:00:00Z');
  await requests.open(dir, { now });
  requests.add('GET', '/api/v2/orders', 200, now);
  requests.flush();
  fs.rmSync(path.join(dir, 'logs'), { recursive: true });
  await requests.open(dir, { now });
  assert.strictEqual(requests.snapshot(now).total.total, 7);
});

test('a request made while the old logs are being read is counted once', async () => {
  const dir = logs(), start = Date.parse(NEXT) + 1000;
  const reading = requests.open(dir, { now: start });
  requests.add('GET', '/api/v2/orders', 200, start + 5);
  fs.appendFileSync(path.join(dir, 'logs', 'detail-2026-12-09.log'), line(new Date(start + 5).toISOString(), '[net] GET /api/v2/orders → 200 in 5 ms'));
  await reading;
  assert.strictEqual(requests.snapshot(start).total.total, 7);
});

test('every TodayTix request the client sends is counted, answered or not', async () => {
  await requests.open(tmp());
  let down = false;
  const client = createClient({
    store: { account: { accessToken: 't', customerId: 'c', expiresAt: Date.now() + 3600e3 }, save() {} },
    settings: () => ({ requestTimeoutMs: 1000 }),
    fetch: async () => { if (down) throw new Error('offline'); return { status: 200, text: async () => '{"data":[]}' }; },
  });
  await client.shows();
  down = true;
  await assert.rejects(client.shows());
  const t = requests.snapshot().total;
  assert.strictEqual(t.total, 2);
  assert.strictEqual(t.failed, 1);
});
