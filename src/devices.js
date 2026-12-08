'use strict';
// Lets several PCs share one account pool (through sync.js's key) while only one of them actually
// holds carts at a time. Each PC heartbeats its own small Firestore document under the shared
// sync key; Settings lists them all and lets you pick which one is allowed to run the bot.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { PROJECT, API_KEY } = require('./sync');

const CONTROL_ID = '_control';   // the one doc in the "devices" collection that is not a device: holds the chosen active device

function readIdentity(dir) {
  const file = path.join(dir, 'device.json');
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (d.id && d.name) return d;
  } catch {}
  const d = { id: crypto.randomBytes(8).toString('hex'), name: os.hostname() || 'This PC' };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(d, null, 2));
  return d;
}

function createDevices({ dir, fetch = globalThis.fetch, now = Date.now, key, name, heartbeatMs = 20000, staleMs, project = PROJECT, apiKey = API_KEY }) {
  const identity = readIdentity(dir);
  const cacheFile = path.join(dir, 'devices-cache.json');
  let cache = { activeId: '', devices: [] };
  try { cache = { ...cache, ...JSON.parse(fs.readFileSync(cacheFile, 'utf8')) }; } catch {}
  const stale = staleMs || Math.max(60000, heartbeatMs * 3);
  const status = { error: '' };
  let timer = null, busy = false;

  const base = () => `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents/vaults/${key()}/devices`;
  const docUrl = (id) => `${base()}/${encodeURIComponent(id)}?key=${apiKey}`;
  const listUrl = () => `${base()}?key=${apiKey}&pageSize=300`;

  const dev = {
    now,
    id: () => identity.id,
    name: () => (typeof name === 'function' ? name() : identity.name),
    rename(n) {
      identity.name = String(n || '').trim() || identity.name;
      fs.writeFileSync(path.join(dir, 'device.json'), JSON.stringify(identity, null, 2));
    },

    /** Tells the cloud this PC is alive, under its own name. Never throws. */
    async heartbeat() {
      try {
        const r = await fetch(docUrl(identity.id), { method: 'PATCH', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ fields: { name: { stringValue: dev.name() }, at: { integerValue: String(dev.now()) } } }) });
        if (!r.ok) throw new Error(`cloud sync failed (${r.status})`);
        status.error = '';
      } catch (e) { status.error = e.message; }
    },

    /** Re-reads every device's last heartbeat and who is chosen to run, in one request. Keeps the old list on failure. */
    async refresh() {
      try {
        const r = await fetch(listUrl());
        if (!r.ok && r.status !== 404) throw new Error(`cloud sync failed (${r.status})`);
        const docs = r.status === 404 ? [] : ((await r.json()).documents || []);
        const devices = [];
        let activeId = '';
        for (const doc of docs) {
          const id = doc.name.split('/').pop();
          if (id === CONTROL_ID) { activeId = doc.fields?.activeDeviceId?.stringValue || ''; continue; }
          devices.push({ id, name: doc.fields?.name?.stringValue || id, at: Number(doc.fields?.at?.integerValue || 0) });
        }
        cache = { activeId, devices };
        fs.writeFileSync(cacheFile, JSON.stringify(cache, null, 2));
        status.error = '';
      } catch (e) { status.error = e.message; }
    },

    /** id = another device's id to become the only one allowed to run; '' lets any device run. Never throws. */
    async setActive(id) {
      const activeId = String(id || '');
      try {
        const r = await fetch(docUrl(CONTROL_ID), { method: 'PATCH', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ fields: { activeDeviceId: { stringValue: activeId }, at: { integerValue: String(dev.now()) } } }) });
        if (!r.ok) throw new Error(`cloud sync failed (${r.status})`);
        status.error = '';
      } catch (e) { status.error = e.message; return; }
      cache = { ...cache, activeId };
      fs.writeFileSync(cacheFile, JSON.stringify(cache, null, 2));
    },

    /** This PC may run the bot: nobody has been chosen, or it is the one chosen. */
    isActiveHere: () => !cache.activeId || cache.activeId === identity.id,

    status: () => ({
      error: status.error, activeId: cache.activeId, you: identity.id,
      devices: cache.devices.map((d) => ({ ...d, online: dev.now() - d.at < stale, you: d.id === identity.id })),
    }),

    /** Starts the periodic heartbeat + refresh. Call once; safe to call without awaiting. */
    start() {
      const tick = async () => {
        if (busy) return; busy = true;
        try { await dev.heartbeat(); await dev.refresh(); } finally { busy = false; }
      };
      tick();
      timer = setInterval(tick, heartbeatMs);
      timer.unref?.();
    },
    stop() { clearInterval(timer); },
  };
  return dev;
}

module.exports = { createDevices };
