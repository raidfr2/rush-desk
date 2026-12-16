'use strict';
// Puts ticket pages on the Firebase Hosting site so Share can open a public link.
// Each ticket keeps the same random path every time it is shared, so an old link keeps working.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { ensureSite, runFirebase, pullLivePages, cliToken, serviceToken, createSetup } = require('./hosting');

const NOINDEX = '<meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer">';

const deployHosting = (siteDir, project, exe, env) => runFirebase(['deploy', '--only', 'hosting', '--project', project], siteDir, exe, env);

/** "row A, seat 4" -> "row-a-seat-4": the readable start of a link. */
const slugOf = (label) => String(label || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

/**
 * siteDir: the folder with firebase.json and public/ (the Firebase Hosting project).
 * dataDir: where the ticket-key -> random-path registry is kept.
 * deploy: replaceable for tests.
 */
function createPublisher({ siteDir, dataDir, project = 'tickets-3637b', siteUrl = 'https://tickets-3637b.web.app', deploy = deployHosting,
  pull = (o) => pullLivePages({ ...o, token: o.key ? () => serviceToken(o.key) : () => cliToken({ run: (args) => runFirebase(args, undefined, o.exe) }) }),
  ready = createSetup({ toolDir: dataDir }) }) {
  const registryFile = path.join(dataDir, 'shared-tickets.json');
  const readRegistry = () => { try { return JSON.parse(fs.readFileSync(registryFile, 'utf8')); } catch { return {}; } };
  let queue = Promise.resolve();

  // A service account key chosen in Settings. It stays in this PC's data folder and is never synced or sent to the page.
  const keyFile = path.join(dataDir, 'ticket-key.json');
  const readKey = () => { try { return JSON.parse(fs.readFileSync(keyFile, 'utf8')); } catch { return null; } };
  const keyInfo = () => { const k = readKey(); return k ? { email: k.client_email } : null; };
  // The tool prefers a Google sign-in over a key, so with a key it gets an empty settings folder of its own.
  const keyEnv = () => ({ ...process.env, FIREBASE_TOKEN: '', XDG_CONFIG_HOME: path.join(dataDir, 'ticket-key-config'), GOOGLE_APPLICATION_CREDENTIALS: keyFile });
  const noAccess = 'This key cannot reach the ticket site. Give its service account the Firebase Hosting Admin role, wait a minute, and try again.';

  async function checkSite(exe, key) {
    ensureSite(siteDir);
    await pull({ siteDir, site: project, siteUrl, exe, key }).catch((e) => { throw key && e.auth ? new Error(noAccess) : e; });
  }

  /** text: the contents of the JSON key file. Kept only if it can read the ticket site. */
  async function useKey(text) {
    let key = null;
    try { key = JSON.parse(text); } catch {}
    if (key?.type !== 'service_account' || !key.client_email || !key.private_key) throw new Error('That file is not a service account key. Choose the JSON file that Google Cloud downloaded.');
    if (key.project_id !== project) throw new Error(`That key belongs to the project ${key.project_id}, but the ticket site is in ${project}.`);
    const check = queue.then(() => checkSite(null, key));
    queue = check.catch(() => {});
    await check;
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(keyFile, JSON.stringify(key), { mode: 0o600 });
    return keyInfo();
  }
  const removeKey = () => fs.rmSync(keyFile, { force: true });

  /** pages: [{ key, html, label }]. Writes every page, deploys the site once, and returns one public URL per page, in order. */
  function publish(pages, { interactive = false } = {}) {
    const run = queue.then(async () => {
      const key = readKey();
      const exe = await ready(key ? { interactive, keyed: true } : { interactive });
      // A sign-in that cannot reach the site: when the person is there, open a new one.
      const orSignInAgain = async (e) => {
        if (e.auth && key) throw new Error(noAccess);
        if (e.auth && interactive) await ready({ interactive, again: true, why: e.message });
        throw e;
      };
      ensureSite(siteDir);
      await pull({ siteDir, site: project, siteUrl, exe, key }).catch(orSignInAgain);   // a deploy replaces the site: have every live page here first
      const registry = readRegistry();
      const urls = pages.map(({ key, html, label }) => {
        // A new link reads like its seat (row-a-seat-4-<random>); the random part keeps it hard to guess. An old link keeps its path.
        if (!registry[key]) { const slug = slugOf(label); registry[key] = (slug ? slug + '-' : '') + crypto.randomBytes(16).toString('hex'); }
        const dir = path.join(siteDir, 'public', registry[key]);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'index.html'), html.replace('<head>', '<head>' + NOINDEX));
        return `${siteUrl}/${registry[key]}/`;
      });
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(registryFile, JSON.stringify(registry, null, 2));
      await deploy(siteDir, project, exe, key ? keyEnv() : undefined).catch(orSignInAgain);
      return urls;
    });
    queue = run.catch(() => {});   // one deploy at a time; a failed one does not block the next
    return run;
  }

  /** The Sign in button: a new Google sign-in, then a check that this account can read the ticket site. Publishes nothing. */
  async function signIn() {
    const key = readKey();   // with a key there is nothing to sign in to: only check it
    const exe = key ? null : await ready({ interactive: true, again: true, wait: true });
    const check = queue.then(() => checkSite(exe, key));
    queue = check.catch(() => {});
    await check;
  }

  /** True when this ticket already has a public link (it was published before). */
  const has = (key) => Boolean(readRegistry()[key]);

  /** The public link of a ticket that was published before, or null. */
  const url = (key) => { const r = readRegistry()[key]; return r ? siteUrl + "/" + r + "/" : null; };

  return { publish, signIn, useKey, removeKey, keyInfo, has, url };
}

module.exports = { createPublisher, slugOf };
