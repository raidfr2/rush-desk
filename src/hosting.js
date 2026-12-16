'use strict';
// The Firebase Hosting side of ticket links. A deploy replaces the WHOLE site with this PC's folder, so before one every live page
// the folder does not have is brought down. Without that, a PC with a new or older folder would break links already sent.
const fs = require('node:fs');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const API = 'https://firebasehosting.googleapis.com/v1beta1';
const CONFIG = {
  hosting: {
    public: 'public',
    ignore: ['firebase.json', '**/.*', '**/node_modules/**'],
    headers: [{ source: '**', headers: [{ key: 'X-Robots-Tag', value: 'noindex, nofollow' }, { key: 'Cache-Control', value: 'no-store' }] }],
  },
};
// Google's Firebase tool as one program from Google: it needs no Node.js and no typing.
const TOOL_URL = 'https://firebase.tools/bin/win/latest';
const OWN_TOOL = 'firebase-cli.exe';   // not firebase.exe: an earlier version saved the wrong build under that name
const SETUP = 'This PC is not signed in to the ticket site. Press Share on a ticket to sign in.';
const tokenFile = () => path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'configstore', 'firebase-tools.json');
const authError = (message) => Object.assign(new Error(message), { auth: true });

/** The Firebase tool on this PC: the app's own download, or one installed by hand. */
function findFirebase(toolDir, env = process.env) {
  if (toolDir && fs.existsSync(path.join(toolDir, OWN_TOOL))) return path.join(toolDir, OWN_TOOL);
  const dirs = [...String(env.PATH || env.Path || '').split(path.delimiter), env.APPDATA && path.join(env.APPDATA, 'npm')];
  for (const dir of dirs.filter(Boolean)) {
    for (const name of ['firebase.exe', 'firebase.cmd']) if (fs.existsSync(path.join(dir, name))) return path.join(dir, name);
  }
  return null;
}

const signedIn = (file = tokenFile()) => { try { return Boolean(JSON.parse(fs.readFileSync(file, 'utf8')).tokens.refresh_token); } catch { return false; } };

async function downloadFirebase(toolDir, { fetch = globalThis.fetch, minBytes = 20e6 } = {}) {
  const exe = path.join(toolDir, OWN_TOOL), part = exe + '.part';
  try {
    fs.mkdirSync(toolDir, { recursive: true });
    const r = await fetch(TOOL_URL, { signal: AbortSignal.timeout(900000) });
    if (!r.ok) throw new Error(`download answered ${r.status}`);
    await pipeline(Readable.fromWeb(r.body), fs.createWriteStream(part));
    const head = Buffer.alloc(2), fd = fs.openSync(part, 'r');
    fs.readSync(fd, head, 0, 2, 0);
    fs.closeSync(fd);
    if (head.toString() !== 'MZ' || fs.statSync(part).size < minBytes) throw new Error('what arrived is not the program');
    fs.renameSync(part, exe);
    fs.rmSync(path.join(toolDir, 'firebase.exe'), { force: true });
    return exe;
  } catch (e) {
    fs.rmSync(part, { force: true });
    throw new Error(`The Firebase tool could not be downloaded (${e.message}).`);
  }
}

/** A window the person can see, in which the tool opens the browser to sign in with Google. Resolves when it closes. */
function signInWindow(exe, again) {
  const args = ['/c', 'start', 'Sign in for ticket links', '/wait', 'cmd', '/c', exe, 'login', ...(again ? ['--reauth'] : [])];
  return new Promise((resolve, reject) => execFile('cmd', args, { timeout: 600000 }, (err) => (err ? reject(new Error('The sign-in was not completed.')) : resolve())));
}

/**
 * ready() returns the Firebase tool once this PC can publish. On a PC that cannot yet, and only when the person asked for it
 * (interactive), it downloads the tool and opens the sign-in in the background, and says to press Share again. With wait (the
 * Sign in button), it returns only once the sign-in is done.
 */
function createSetup({ toolDir, find = () => findFirebase(toolDir), download = () => downloadFirebase(toolDir), signIn = signInWindow, isSignedIn = signedIn }) {
  let running = null, failed = '';
  return async function ready({ interactive = false, again = false, why = '', wait = false, keyed = false } = {}) {
    const exe = find();
    if (keyed) {   // a key file signs in by itself: only the tool is needed
      if (exe) return exe;
      if (!interactive) throw new Error('Ticket links need the Firebase tool. Press Share on a ticket once to download it.');
      return download();
    }
    if (!again && exe && isSignedIn()) return exe;
    if (!interactive) throw new Error('Ticket links are not set up on this PC yet. Press Share on a ticket once to set them up.');
    const last = failed;
    if (!running) {
      failed = '';
      running = (async () => {
        const tool = find() || await download();
        if (again || !isSignedIn()) await signIn(tool, again);
        if (!isSignedIn()) throw new Error('The sign-in was not completed.');
      })().catch((e) => { failed = e.message; }).finally(() => { running = null; });
    }
    if (wait) {
      await running;
      if (failed) throw new Error(failed);
      return find();
    }
    throw new Error(`${why ? why + ' ' : ''}Setting up ticket links on this PC (only once). A sign-in window opens, after a download of a few minutes if needed: `
      + 'answer its questions, sign in with the Google account that owns the ticket site, then press Share again.' + (last ? ` The last try failed: ${last}` : ''));
  };
}

/** The access token of a service account key (the JSON file from Google Cloud): a signed request, no window. */
async function serviceToken(key, { fetch = globalThis.fetch, now = Date.now } = {}) {
  const url = 'https://oauth2.googleapis.com/token';   // fixed here: the key is never sent where the file says
  const part = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const at = Math.floor(now() / 1000);
  const body = part({ alg: 'RS256', typ: 'JWT' }) + '.' + part({ iss: key.client_email, scope: 'https://www.googleapis.com/auth/cloud-platform', aud: url, iat: at, exp: at + 3600 });
  let signature;
  try { signature = crypto.sign('RSA-SHA256', Buffer.from(body), key.private_key).toString('base64url'); }
  catch { throw new Error('The private key in this file cannot be read.'); }
  const r = await fetch(url, { method: 'POST', body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: body + '.' + signature }), signal: AbortSignal.timeout(30000) })
    .catch((e) => { throw new Error(`Cannot reach Google to check the key (${e.cause?.code || e.message}). Try again.`); });
  const answer = await r.json().catch(() => ({}));
  if (!r.ok || !answer.access_token) throw new Error(`Google refused this key (${answer.error || r.status}). It may have been deleted, or this PC's clock is wrong.`);
  return answer.access_token;
}

/** Make the hosting folder when this PC has none. */
function ensureSite(siteDir) {
  fs.mkdirSync(path.join(siteDir, 'public'), { recursive: true });
  const config = path.join(siteDir, 'firebase.json');
  if (!fs.existsSync(config)) fs.writeFileSync(config, JSON.stringify(CONFIG, null, 2));
}

/** Run the Firebase command-line tool. */
function runFirebase(args, cwd, exe = 'firebase', env = process.env) {
  const direct = /\.exe$/i.test(exe);
  return new Promise((resolve, reject) => {
    execFile(direct ? exe : 'cmd', direct ? args : ['/c', exe, ...args], { cwd, env, windowsHide: true, timeout: 300000 }, (err, stdout, stderr) => {
      if (!err) return resolve();
      const said = String(stderr || stdout || err.message).trim();
      if (/not recognized|command not found|firebase login|authentication|credentials/i.test(said)) return reject(authError(SETUP));
      reject(new Error(`Firebase ${args[0]} failed: ` + said.split('\n').slice(-2).join(' ')));
    });
  });
}

/** The access token of this PC's Firebase sign-in, the same one the deploy uses. Any firebase command renews an old one. */
async function cliToken({ file = tokenFile(), run = runFirebase } = {}) {
  const read = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')).tokens; } catch { return null; } };
  let tokens = read();
  if (!tokens?.access_token || !(tokens.expires_at > Date.now() + 60e3)) { await run(['projects:list']); tokens = read(); }
  if (!tokens?.access_token) throw authError(SETUP);
  return tokens.access_token;
}

/** Download the live pages that are not in siteDir/public. Returns how many were downloaded; throws if any could not be. */
async function pullLivePages({ siteDir, site, siteUrl, token = cliToken, fetch = globalThis.fetch }) {
  const root = path.resolve(siteDir, 'public');
  const bearer = await token();
  const get = async (what) => {
    const r = await fetch(API + what, { headers: { Authorization: 'Bearer ' + bearer }, signal: AbortSignal.timeout(30000) });
    if (!r.ok) {
      const denied = r.status === 401 || r.status === 403;
      const message = `Cannot read the ticket site (${r.status}), so nothing was published: publishing now could remove links already sent.`;
      throw denied ? authError(message + ' The account signed in on this PC cannot reach it.') : new Error(message);
    }
    return r.json();
  };
  const version = (await get(`/sites/${site}/channels/live/releases?pageSize=1`)).releases?.[0]?.version?.name;
  if (!version) return 0;
  const missing = [];
  let next = '';
  do {
    const page = await get(`/${version}/files?pageSize=1000&status=ACTIVE${next && '&pageToken=' + encodeURIComponent(next)}`);
    for (const { path: live } of page.files || []) {
      if (live.startsWith('/__/')) continue;   // Firebase makes these itself
      const file = path.resolve(root, '.' + live);
      if (!file.startsWith(root + path.sep)) throw new Error('The ticket site lists an unexpected path: ' + live);
      if (!fs.existsSync(file)) missing.push({ live, file });
    }
    next = page.nextPageToken || '';
  } while (next);

  let done = 0;
  const worker = async () => {
    while (done < missing.length) {
      const { live, file } = missing[done++];
      const r = await fetch(siteUrl + encodeURI(live), { signal: AbortSignal.timeout(30000) });
      if (!r.ok) throw new Error(`Could not download the live page ${live} (${r.status}), so nothing was published.`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  return missing.length;
}

module.exports = { ensureSite, runFirebase, cliToken, serviceToken, pullLivePages, createSetup, findFirebase, downloadFirebase };
