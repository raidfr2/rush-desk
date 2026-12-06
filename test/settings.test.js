const test = require('node:test'), assert = require('node:assert/strict');
const { DEFAULTS, FIELDS, GROUPS, clean } = require('../src/settings');

test('defaults keep the current 1 second retries', () => {
  const s = clean({});
  assert.equal(s.retryEarlyMs, 1000); assert.equal(s.retryOpenMs, 1000); assert.equal(s.retryBusyMs, 1000);
  assert.equal(s.leadSeconds, 120); assert.equal(s.maxFails, 5);
});
test('waits are accepted as entered, with no minimum or maximum', () => {
  const s = clean({ retryEarlyMs: 50, retryOpenMs: 0, retryBusyMs: 250, idleMs: 1, maxFails: 999, rateLimitMs: 900000 });
  assert.equal(s.retryEarlyMs, 50); assert.equal(s.retryOpenMs, 0); assert.equal(s.retryBusyMs, 250);
  assert.equal(s.idleMs, 1); assert.equal(s.maxFails, 999); assert.equal(s.rateLimitMs, 900000);
});
test('waits are whole numbers, negatives become zero, and junk falls back to the default', () => {
  const s = clean({ retryOpenMs: -4, retryEarlyMs: '250.6', maxFails: 'abc' });
  assert.equal(s.retryOpenMs, 0);
  assert.equal(s.retryEarlyMs, 251);
  assert.equal(s.maxFails, DEFAULTS.maxFails);
});
test('every setting has a label, a plain explanation and a described group', () => {
  for (const k of Object.keys(DEFAULTS)) {
    const f = FIELDS.find((x) => x.key === k); assert.ok(f, k);
    assert.ok(f.label && f.help && f.group, k);
    if (f.type === 'number') assert.equal(typeof f.unit, 'string', k);
    assert.equal(f.min, undefined, k); assert.equal(f.max, undefined, k);   // no hidden limits
  }
  const names = GROUPS.map((g) => g.name);
  for (const f of FIELDS) assert.ok(names.includes(f.group), f.key);
  for (const g of GROUPS) assert.ok(g.help && FIELDS.some((f) => f.group === g.name), g.name);
});

test('the default Firefox path is a real Windows path, backslashes intact', () => {
  assert.equal(require('../src/settings').DEFAULTS.firefoxPath, String.raw`E:\Bots\firefox\firefox\firefox.exe`);
});

test('the city is one of the listed choices, New York unless chosen', () => {
  const { clean, FIELDS } = require('../src/settings');
  assert.equal(clean({}).city, '1');
  assert.equal(clean({ city: '2' }).city, '2');
  assert.equal(clean({ city: 3 }).city, '3');
  assert.equal(clean({ city: '99' }).city, '1');
  const field = FIELDS.find((f) => f.key === 'city');
  assert.deepEqual(field.options.map((o) => o.name), ['New York', 'London', 'Chicago']);
});
