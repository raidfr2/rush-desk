'use strict';
// Closing the window (the X) should close the app. Each open page says it is alive every few seconds and says goodbye
// when it is closed; when the last page is gone the app quits. A reload says goodbye and comes straight back, so a short
// grace period keeps that from quitting. A page that vanished without a goodbye (crash) is dropped after staleMs (a window left minimized only reports about once a minute, so this stays well above that).
function createPageWatch({ quit, graceMs = 6000, staleMs = 150000, checkMs = 2000, now = Date.now, timer = true }) {
  const pages = new Map();   // page id -> last time it was heard from
  let everSeen = false, goneAt = 0, lastCheck = now(), quitting = false;
  const check = () => {
    // This timer itself was frozen (the PC slept): the pages could not report either, so nobody has vanished.
    if (now() - lastCheck > checkMs * 5) for (const id of pages.keys()) pages.set(id, now());
    lastCheck = now();
    for (const [id, at] of pages) if (now() - at > staleMs) { pages.delete(id); goneAt = now(); }
    if (everSeen && pages.size === 0 && goneAt && now() - goneAt >= graceMs && !quitting) { quitting = true; quit(); }
  };
  let handle = null;
  if (timer) { handle = setInterval(check, checkMs); handle.unref?.(); }
  return {
    beat(id) { pages.set(String(id), now()); everSeen = true; goneAt = 0; },
    bye(id) { if (pages.delete(String(id)) && pages.size === 0) goneAt = now(); },
    check,
    count: () => pages.size,
  };
}
module.exports = { createPageWatch };
