'use strict';
/** A wait in words: "250 ms", "1.5 s", "2 min 5 s", "3 h 10 min". */
function span(ms) {
  ms = Math.max(0, Math.round(ms));
  if (ms < 1000) return ms + ' ms';
  if (ms < 59950) return +(ms / 1000).toFixed(1) + ' s';
  const s = Math.round(ms / 1000);
  const [big, a, small, b] = s < 3600 ? [Math.floor(s / 60), 'min', s % 60, 's'] : [Math.floor(s / 3600), 'h', Math.floor((s % 3600) / 60), 'min'];
  return `${big} ${a}` + (small ? ` ${small} ${b}` : '');
}
const clock = (at) => new Date(at).toTimeString().slice(0, 8);
module.exports = { span, clock };
