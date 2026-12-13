'use strict';
// Puts ticket pages on the Firebase Hosting site so Share can open a public link.
// Each ticket keeps the same random path every time it is shared, so an old link keeps working.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

const NOINDEX = '<meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer">';

function deployHosting(siteDir, project) {
  return new Promise((resolve, reject) => {
    execFile('cmd', ['/c', 'firebase', 'deploy', '--only', 'hosting', '--project', project], { cwd: siteDir, windowsHide: true, timeout: 300000 }, (err, stdout, stderr) => {
      if (err) reject(new Error('Firebase deploy failed: ' + String(stderr || stdout || err.message).trim().split('\n').slice(-2).join(' ')));
      else resolve();
    });
  });
}

/** "row A, seat 4" -> "row-a-seat-4": the readable start of a link. */
const slugOf = (label) => String(label || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

/**
 * siteDir: the folder with firebase.json and public/ (the Firebase Hosting project).
 * dataDir: where the ticket-key -> random-path registry is kept.
 * deploy: replaceable for tests.
 */
function createPublisher({ siteDir, dataDir, project = 'tickets-3637b', siteUrl = 'https://tickets-3637b.web.app', deploy = deployHosting }) {
  const registryFile = path.join(dataDir, 'shared-tickets.json');
  const readRegistry = () => { try { return JSON.parse(fs.readFileSync(registryFile, 'utf8')); } catch { return {}; } };
  let queue = Promise.resolve();

  /** pages: [{ key, html, label }]. Writes every page, deploys the site once, and returns one public URL per page, in order. */
  function publish(pages) {
    const run = queue.then(async () => {
      // The Firebase hosting folder is needed to put a ticket online. On a PC without it, say so instead of failing on a folder.
      if (!fs.existsSync(path.join(siteDir, 'public'))) throw new Error('Ticket links are not set up on this PC: the hosting folder ' + siteDir + ' is missing. Copy the tickets-hosting folder here, or set RD_TICKET_SITE to it.');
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
      await deploy(siteDir, project);
      return urls;
    });
    queue = run.catch(() => {});   // one deploy at a time; a failed one does not block the next
    return run;
  }

  /** True when this ticket already has a public link (it was published before). */
  const has = (key) => Boolean(readRegistry()[key]);

  /** The public link of a ticket that was published before, or null. */
  const url = (key) => { const r = readRegistry()[key]; return r ? siteUrl + "/" + r + "/" : null; };

  return { publish, has, url };
}

module.exports = { createPublisher, slugOf };
