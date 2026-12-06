const test = require('node:test'), assert = require('node:assert/strict');
const { wantFor, seatSizes, cleanCell } = require('../src/plan');

test('a time cell wins over the any-time cell, including when it is off', () => {
  assert.equal(wantFor({ any: 1, '19:00': 2 }, '19:00'), 2);
  assert.equal(wantFor({ any: 1, '19:00': 0 }, '19:00'), 0);
  assert.equal(wantFor({ any: 'any' }, '14:00'), 'any');
  assert.equal(wantFor({}, '14:00'), 0);
});
test('a chosen number is tried exactly, even above the window maximum', () => {
  assert.deepEqual(seatSizes(2, { maxTickets: 2, minTickets: 1 }), [2]);
  assert.deepEqual(seatSizes(2, { maxTickets: 1, minTickets: 1 }), [2]);
});
test('only "any" steps down, from the window maximum to its minimum', () => {
  assert.deepEqual(seatSizes('any', { maxTickets: 4, minTickets: 1 }), [4, 3, 2, 1]);
  assert.deepEqual(seatSizes('any', { maxTickets: 2, minTickets: 2 }), [2]);
  assert.deepEqual(seatSizes(0, { maxTickets: 2 }), []);
});
test('cells only accept off, 1 to 4, or any', () => {
  assert.equal(cleanCell('2'), 2); assert.equal(cleanCell('any'), 'any'); assert.equal(cleanCell(0), 0);
  assert.equal(cleanCell(9), 0); assert.equal(cleanCell('m'), 0);
});

test('carts: 1 to 4, and no limit (null) when not set', () => {
  const { cleanCarts } = require('../src/plan');
  assert.equal(cleanCarts(undefined), null);
  assert.equal(cleanCarts('3'), 3);
  assert.equal(cleanCarts(4), 4);
  assert.equal(cleanCarts(0), null);
  assert.equal(cleanCarts(9), null);
  assert.equal(cleanCarts('x'), null);
});
