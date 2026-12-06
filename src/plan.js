'use strict';
// A plan is the same every day. cells: { any: v, "19:00": v } where v is 0 (off), 1-4 (exactly that many) or "any".
function cleanCell(v) {
  if (v === 'any') return 'any';
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 4 ? n : 0;
}
/** Carts for a show: how many holds to place for it each day, 1 to 4. Not set (null) means no limit, as before. */
function cleanCarts(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 4 ? n : null;
}
function wantFor(cells = {}, time) {
  return cells[time] !== undefined ? cells[time] : (cells.any ?? 0);
}
function seatSizes(want, win = {}) {
  if (want === 'any') {
    const max = Math.max(1, Math.min(4, win.maxTickets || 2)), min = Math.min(max, Math.max(1, win.minTickets || 1));
    return Array.from({ length: max - min + 1 }, (_, i) => max - i);
  }
  return want >= 1 ? [want] : [];   // a chosen number is never lowered
}
module.exports = { cleanCell, cleanCarts, wantFor, seatSizes };
