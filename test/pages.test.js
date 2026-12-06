const test = require('node:test'), assert = require('node:assert/strict');
const { createPageWatch } = require('../src/pages');

function setup(opts = {}) {
  let t = 1e6, quit = 0;
  const w = createPageWatch({ quit: () => quit++, now: () => t, timer: false, graceMs: 6000, staleMs: 600000, checkMs: 2000, ...opts });
  return { w, at: (ms) => { t = ms; }, tick: (ms) => { t += ms; w.check(); }, quits: () => quit };
}

test('the app quits a moment after the last window says goodbye', () => {
  const s = setup();
  s.w.beat('a'); s.tick(2000);
  s.w.bye('a'); s.tick(2000);
  assert.equal(s.quits(), 0);
  s.tick(5000);
  assert.equal(s.quits(), 1);
});

test('a reload (goodbye, then straight back) does not quit', () => {
  const s = setup();
  s.w.beat('a'); s.w.bye('a'); s.tick(1500); s.w.beat('b'); s.tick(20000);
  assert.equal(s.quits(), 0);
});

test('it stays open while any window is left, and never quits before a window was ever seen', () => {
  const s = setup();
  s.tick(60000);
  assert.equal(s.quits(), 0);
  s.w.beat('a'); s.w.beat('b'); s.w.bye('a'); s.tick(30000); s.w.beat('b');
  assert.equal(s.quits(), 0);
  s.w.bye('b'); s.tick(7000);
  assert.equal(s.quits(), 1);
});

test('a window that vanished without goodbye is dropped after a long silence, but not after the PC slept', () => {
  const s = setup();
  s.w.beat('a');
  for (let i = 0; i < 5; i++) s.tick(2000);
  s.tick(700000);                    // one huge jump: the timer was frozen (sleep), so nothing counts as vanished
  assert.equal(s.w.count(), 1);
  assert.equal(s.quits(), 0);
  for (let i = 0; i < 306; i++) s.tick(2000);   // then silence in normal steps, longer than staleMs
  assert.equal(s.quits(), 1);
});
