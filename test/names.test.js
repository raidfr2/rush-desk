const test = require('node:test'), assert = require('node:assert/strict');
const { randomName } = require('../src/names');

test('a random name has a first and a last name, and different calls vary', () => {
  const seen = new Set();
  for (let i = 0; i < 40; i++) { const n = randomName(); assert.match(n.firstName, /^[A-Z][a-z]+$/); assert.match(n.lastName, /^[A-Z][a-z]+$/); seen.add(n.firstName + n.lastName); }
  assert.ok(seen.size > 10);
  assert.deepEqual(randomName(() => 0), { firstName: 'James', lastName: 'Smith' });
});
