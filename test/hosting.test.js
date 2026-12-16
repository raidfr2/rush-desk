const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { pullLivePages, cliToken, serviceToken, createSetup, findFirebase, downloadFirebase } = require('../src/hosting');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rd-host-'));
const json = (body) => new Response(JSON.stringify(body), { status: 200 });
/** A pretend Firebase: the list of live files (in two parts) and the public site. */
function firebase(files, { siteStatus = 200 } = {}) {
  const asked = [];
  const fetch = async (url, options = {}) => {
    asked.push([url, options.headers?.Authorization || '']);
    if (url.includes('/releases')) return json({ releases: [{ version: { name: 'sites/s/versions/v1' } }] });
    if (url.includes('/versions/v1/files')) return json(url.includes('pageToken=next') ? { files: files.slice(1) } : { files: files.slice(0, 1), nextPageToken: 'next' });
    return new Response('LIVE ' + new URL(url).pathname, { status: siteStatus });
  };
  return { fetch, asked };
}
const pull = (siteDir, fetch) => pullLivePages({ siteDir, site: 's', siteUrl: 'https://s.web.app', token: async () => 'TOKEN', fetch });

test('live pages the folder does not have are downloaded, and pages it has are left alone', async () => {
  const siteDir = tmp();
  fs.mkdirSync(path.join(siteDir, 'public', 'mine'), { recursive: true });
  fs.writeFileSync(path.join(siteDir, 'public', 'mine', 'index.html'), 'LOCAL');
  const fb = firebase([{ path: '/mine/index.html' }, { path: '/theirs/index.html' }, { path: '/__/firebase/init.js' }]);   // the last one is Firebase's own
  assert.equal(await pull(siteDir, fb.fetch), 1);
  assert.equal(fs.readFileSync(path.join(siteDir, 'public', 'mine', 'index.html'), 'utf8'), 'LOCAL');
  assert.equal(fs.readFileSync(path.join(siteDir, 'public', 'theirs', 'index.html'), 'utf8'), 'LIVE /theirs/index.html');
  assert.ok(fb.asked.filter(([u]) => u.includes('web.app')).every(([, auth]) => !auth), 'the sign-in is never sent to the public site');
});

test('a page that cannot be downloaded stops everything, and a path outside the folder is refused', async () => {
  await assert.rejects(pull(tmp(), firebase([{ path: '/a/index.html' }], { siteStatus: 404 }).fetch), /a\/index\.html/);
  await assert.rejects(pull(tmp(), firebase([{ path: '/../../evil.txt' }]).fetch), /unexpected/);
});

test('a site nothing was published to yet has nothing to bring down', async () => {
  assert.equal(await pull(tmp(), async () => json({})), 0);
});

test('the Firebase sign-in is renewed when old, and a PC without one is told what to do', async () => {
  const file = path.join(tmp(), 'firebase-tools.json');
  const write = (tokens) => fs.writeFileSync(file, JSON.stringify({ tokens }));
  write({ access_token: 'OLD', expires_at: Date.now() - 1000 });
  const ran = [];
  assert.equal(await cliToken({ file, run: async (args) => { ran.push(args); write({ access_token: 'NEW', expires_at: Date.now() + 3600e3 }); } }), 'NEW');
  assert.equal(await cliToken({ file, run: async () => { throw new Error('must not run'); } }), 'NEW');
  assert.deepEqual(ran, [['projects:list']]);
  await assert.rejects(cliToken({ file: path.join(tmp(), 'none.json'), run: async () => {} }), /Press Share/);
});

/** A pretend PC: whether it has the tool and a sign-in, and what the setup did on it. */
function pc({ tool = null, signedIn = false, signInFails = false } = {}) {
  const state = { tool, signedIn, did: [] };
  const ready = createSetup({
    find: () => state.tool, isSignedIn: () => state.signedIn,
    download: async () => { state.did.push('download'); return (state.tool = 'firebase.exe'); },
    signIn: async (exe, again) => { state.did.push('sign in ' + exe + (again ? ' again' : '')); await new Promise((r) => setTimeout(r, 10)); if (!signInFails) state.signedIn = true; },
  });
  return { state, ready };
}
const settle = () => new Promise((r) => setTimeout(r, 40));

test('a PC that is already set up publishes without downloading or signing in', async () => {
  const { state, ready } = pc({ tool: 'firebase.cmd', signedIn: true });
  assert.equal(await ready(), 'firebase.cmd');
  assert.deepEqual(state.did, []);
});

test('pressing Share on a new PC gets the tool and opens the sign-in once; nothing opens by itself in the background', async () => {
  const { state, ready } = pc();
  await assert.rejects(ready(), /Press Share/);
  assert.deepEqual(state.did, []);
  await assert.rejects(ready({ interactive: true }), /Setting up ticket links/);
  await assert.rejects(ready({ interactive: true }), /Setting up ticket links/);
  await settle();
  assert.deepEqual(state.did, ['download', 'sign in firebase.exe']);
  assert.equal(await ready({ interactive: true }), 'firebase.exe');
});

test('a sign-in that was not finished is said at the next try, and a wrong account can be changed', async () => {
  const failed = pc({ tool: 'firebase.exe', signInFails: true });
  await assert.rejects(failed.ready({ interactive: true }), /Setting up/);
  await settle();
  await assert.rejects(failed.ready({ interactive: true }), /last try failed: The sign-in was not completed/);
  const wrong = pc({ tool: 'firebase.exe', signedIn: true });
  await assert.rejects(wrong.ready({ interactive: true, again: true, why: 'That account cannot reach the site.' }), /cannot reach the site.*Setting up/);
  await settle();
  assert.deepEqual(wrong.state.did, ['sign in firebase.exe again']);
});

test('the tool is found in the app\'s own folder or on the PATH', () => {
  const own = tmp(), onPath = tmp();
  assert.equal(findFirebase(own, { PATH: onPath }), null);
  fs.writeFileSync(path.join(onPath, 'firebase.cmd'), '');
  assert.equal(findFirebase(own, { PATH: onPath }), path.join(onPath, 'firebase.cmd'));
  fs.writeFileSync(path.join(own, 'firebase.exe'), '');   // the wrong build an earlier version saved: never used
  assert.equal(findFirebase(own, { PATH: onPath }), path.join(onPath, 'firebase.cmd'));
  fs.writeFileSync(path.join(own, 'firebase-cli.exe'), '');
  assert.equal(findFirebase(own, { PATH: onPath }), path.join(own, 'firebase-cli.exe'));
});

test('only a whole program is kept after the download', async () => {
  const dir = tmp();
  const answer = (body, status = 200) => async (url) => { assert.match(url, /^https:\/\/firebase\.tools\//); return new Response(body, { status }); };
  await assert.rejects(downloadFirebase(dir, { fetch: answer('<html>not it</html>'), minBytes: 4 }), /could not be downloaded/);
  await assert.rejects(downloadFirebase(dir, { fetch: answer('gone', 404), minBytes: 4 }), /could not be downloaded/);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(await downloadFirebase(dir, { fetch: answer('MZ program'), minBytes: 4 }), path.join(dir, 'firebase-cli.exe'));
  assert.deepEqual(fs.readdirSync(dir), ['firebase-cli.exe']);
});

test('with wait, the sign-in button gets the tool once the sign-in is done, or why it failed', async () => {
  const good = pc({ tool: 'firebase.exe', signedIn: true });
  assert.equal(await good.ready({ interactive: true, again: true, wait: true }), 'firebase.exe');
  assert.deepEqual(good.state.did, ['sign in firebase.exe again']);
  const failed = pc({ tool: 'firebase.exe', signInFails: true });
  await assert.rejects(failed.ready({ interactive: true, again: true, wait: true }), /not completed/);
});

test('a service account key is traded for an access token with a signed request', async () => {
  const crypto = require('node:crypto');
  const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const key = { client_email: 'a@b.iam.gserviceaccount.com', private_key: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }) };
  let sent;
  const token = await serviceToken(key, { fetch: async (url, o) => { sent = { url, body: new URLSearchParams(o.body) }; return new Response(JSON.stringify({ access_token: 'tok' })); } });
  assert.equal(token, 'tok');
  assert.equal(sent.url, 'https://oauth2.googleapis.com/token');
  const [head, claims, signature] = sent.body.get('assertion').split('.');
  assert.ok(crypto.verify('RSA-SHA256', Buffer.from(head + '.' + claims), pair.publicKey, Buffer.from(signature, 'base64url')));
  assert.equal(JSON.parse(Buffer.from(claims, 'base64url')).iss, key.client_email);
  await assert.rejects(serviceToken(key, { fetch: async () => new Response('{"error":"invalid_grant"}', { status: 400 }) }), /refused this key/);
});

test('with a key, the tool is enough: no sign-in is asked for', async () => {
  const has = pc({ tool: 'firebase.exe' });
  assert.equal(await has.ready({ keyed: true }), 'firebase.exe');
  assert.deepEqual(has.state.did, []);
  const none = pc({});
  await assert.rejects(none.ready({ keyed: true }), /Press Share/);
  assert.equal(await none.ready({ keyed: true, interactive: true }), 'firebase.exe');
  assert.deepEqual(none.state.did, ['download']);
});
