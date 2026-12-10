'use strict';
// How much data has gone through the proxies: counted on the proxy connections themselves (what the proxy provider bills).
const fs = require('node:fs');

const state = { sent: 0, received: 0, requests: 0, since: Date.now(), by: {} };
let file = null, dirty = false, timer = null;

const keyOf = (proxy) => `${proxy.host}:${proxy.port}`;   // never the login

function save() {
  dirty = false;
  if (file) try { fs.writeFileSync(file, JSON.stringify(state)); } catch {}
}
/** Add the bytes one proxy connection carried. `requests` is how many requests the connection stands for. */
function add(proxy, sent, received, requests = 0) {
  if (!proxy || !(sent || received || requests)) return;
  const b = state.by[keyOf(proxy)] ||= { sent: 0, received: 0, requests: 0 };
  b.sent += sent || 0; b.received += received || 0; b.requests += requests;
  state.sent += sent || 0; state.received += received || 0; state.requests += requests;
  dirty = true;
  if (file && !timer) { timer = setTimeout(() => { timer = null; if (dirty) save(); }, 5000); timer.unref(); }
}
const snapshot = () => ({ sent: state.sent, received: state.received, requests: state.requests, since: state.since, by: { ...state.by } });
function reset() { Object.assign(state, { sent: 0, received: 0, requests: 0, since: Date.now(), by: {} }); save(); }
/** Keep the numbers in a file, so they survive a restart. */
function persistTo(path) {
  file = path;
  try {
    const old = JSON.parse(fs.readFileSync(path, 'utf8'));
    if (old && typeof old === 'object') Object.assign(state, { sent: +old.sent || 0, received: +old.received || 0, requests: +old.requests || 0, since: +old.since || Date.now(), by: old.by || {} });
  } catch {}
}
const flush = () => { if (dirty) save(); };

module.exports = { add, snapshot, reset, persistTo, flush };
