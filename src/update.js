'use strict';
// Self-update from GitHub Releases: finds a newer RushDesk.exe, downloads it, and swaps it in.
// Windows will not let a running exe be overwritten, but it does let it be renamed, so the old one is moved aside
// and the new one takes its name. The new version starts the next time Rush Desk is opened (or on Restart).
const fs = require('node:fs');
const path = require('node:path');

const REPO = 'raidfr2/rush-desk-releases';
const ASSET = 'RushDesk.exe';

/** "v1.2.10" -> [1,2,10]; anything that is not a plain version -> null. */
const parse = (v) => { const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v || '').trim()); return m ? m.slice(1).map(Number) : null; };
function newer(a, b) {
  const x = parse(a), y = parse(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

function createUpdater({ version, exePath, fetch = globalThis.fetch, repo = REPO, token = '', packed = true, onReady = () => {} }) {
  const dir = path.dirname(exePath);
  const staged = path.join(dir, 'RushDesk.new.exe');
  const old = path.join(dir, 'RushDesk.old.exe');
  const status = { version, latest: '', ready: false, checking: false, error: '', at: 0 };
  const headers = (extra) => ({ 'user-agent': 'rush-desk', ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra });
  try { fs.rmSync(old, { force: true }); } catch {}   // left over from the last update, free now that we are the new copy
  try { fs.rmSync(staged, { force: true }); } catch {}

  async function check() {
    if (!packed || status.checking || status.ready) return status;
    status.checking = true; status.error = '';
    try {
      const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, { headers: headers({ accept: 'application/vnd.github+json' }) });
      if (res.status === 404) throw new Error('no release published yet');
      if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
      const rel = await res.json();
      status.latest = String(rel.tag_name || '').replace(/^v/, '');
      status.at = Date.now();
      if (!newer(status.latest, version)) return status;
      const asset = (rel.assets || []).find((a) => a.name === ASSET);
      if (!asset) throw new Error(`release ${rel.tag_name} has no ${ASSET}`);
      const dl = await fetch(token ? asset.url : asset.browser_download_url, { headers: headers({ accept: 'application/octet-stream' }), redirect: 'follow' });
      if (!dl.ok) throw new Error(`download failed (${dl.status})`);
      const bytes = Buffer.from(await dl.arrayBuffer());
      if (bytes.length < 1e6 || bytes.readUInt16LE(0) !== 0x5a4d) throw new Error('the download is not a program');
      if (asset.size && bytes.length !== asset.size) throw new Error('the download is incomplete');
      fs.writeFileSync(staged, bytes);
      fs.renameSync(exePath, old);
      try { fs.renameSync(staged, exePath); }
      catch (e) { fs.renameSync(old, exePath); throw e; }   // never leave the folder without a working exe
      status.ready = true;
      onReady(status.latest);
    } catch (e) { status.error = e.message; try { fs.rmSync(staged, { force: true }); } catch {} }
    finally { status.checking = false; }
    return status;
  }
  // available: a newer version exists on GitHub (even while it is still downloading or after a failed download).
  return { check, status: () => ({ ...status, available: newer(status.latest, version) }) };
}
module.exports = { createUpdater, newer, parse, REPO };
