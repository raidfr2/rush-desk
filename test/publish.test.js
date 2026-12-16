const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { createPublisher } = require('../src/publish');

function setup(deploy) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-publish-'));
  const siteDir = path.join(root, 'site');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(siteDir, 'public'), { recursive: true });   // the hosting folder has a public folder
  const calls = [];
  const publisher = createPublisher({ ready: async () => {}, siteDir, dataDir, siteUrl: 'https://example.test', pull: async () => {}, deploy: async (dir, project) => { calls.push({ dir, project }); if (deploy) await deploy(); } });
  return { siteDir, dataDir, publisher, calls };
}

test('publish writes each page under a random path, deploys once, and returns the public URLs in order', async () => {
  const { siteDir, publisher, calls } = setup();
  const urls = await publisher.publish([{ key: '1-0', html: '<html><head></head><body>one</body></html>' }, { key: '1-1', html: '<html><head></head><body>two</body></html>' }]);
  assert.equal(urls.length, 2);
  assert.match(urls[0], /^https:\/\/example\.test\/[0-9a-f]{32}\/$/);
  assert.notEqual(urls[0], urls[1]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].dir, siteDir);
  const token = urls[0].split('/')[3];
  const html = fs.readFileSync(path.join(siteDir, 'public', token, 'index.html'), 'utf8');
  assert.match(html, /<meta name="robots" content="noindex,nofollow">/);
  assert.match(html, /<body>one<\/body>/);
});

test('the same ticket keeps the same public path when shared again', async () => {
  const { publisher } = setup();
  const first = await publisher.publish([{ key: '7-0', html: '<head></head>v1' }]);
  const second = await publisher.publish([{ key: '7-0', html: '<head></head>v2' }]);
  assert.equal(first[0], second[0]);
});

test('a failed deploy is reported, and the next publish still runs', async () => {
  let fail = true;
  const { publisher } = setup(async () => { if (fail) { fail = false; throw new Error('Firebase deploy failed: offline'); } });
  await assert.rejects(publisher.publish([{ key: '9-0', html: '<head></head>' }]), /offline/);
  const urls = await publisher.publish([{ key: '9-0', html: '<head></head>' }]);
  assert.match(urls[0], /^https:\/\/example\.test\//);
});

test('publishNewTickets publishes only upcoming tickets that have no link yet', async () => {
  const { publishNewTickets } = require('../src/app');
  const now = () => Date.parse('2026-12-05T12:00:00Z');
  const orders = [
    { id: '1', show: 'Past', at: now() - 3600e3, barcodes: [{ image: 'a' }] },
    { id: '2', show: 'New', at: now() + 3600e3, barcodes: [{ image: 'b' }, { image: 'c' }] },
    { id: '3', show: 'Known', at: now() + 3600e3, barcodes: [{ image: 'd' }] },
    { id: '4', show: 'No codes yet', at: now() + 3600e3, barcodes: [] },
  ];
  const client = { orders: async () => ({ orders, errors: [] }) };
  const known = new Set(['3-0']);
  const published = [];
  const publisher = { has: (k) => known.has(k), publish: async (pages) => { published.push(...pages.map((p) => p.key)); return pages.map(() => 'u'); } };
  const count = await publishNewTickets({ client, publisher, now });
  assert.equal(count, 2);
  assert.deepEqual(published, ['2-0', '2-1']);
});

test('a PC without the hosting folder gets one, and the live pages are brought down before anything is deployed', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-pub-'));
  const siteDir = path.join(dataDir, 'new-site');   // does not exist, like on another PC
  const steps = [];
  const pub = createPublisher({ ready: async () => {}, siteDir, dataDir, pull: async (o) => { steps.push('pull ' + (o.siteDir === siteDir)); }, deploy: async () => { steps.push('deploy'); } });
  await pub.publish([{ key: 'k', html: '<head></head>x' }]);
  assert.deepEqual(steps, ['pull true', 'deploy']);
  const config = JSON.parse(fs.readFileSync(path.join(siteDir, 'firebase.json'), 'utf8'));
  assert.equal(config.hosting.public, 'public');
  assert.ok(config.hosting.headers[0].headers.some((h) => h.key === 'X-Robots-Tag'), 'the pages stay out of search engines');
});

test('if the live pages cannot be read, nothing is deployed, so no link sent earlier can disappear', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-pub-'));
  let deployed = false;
  const pub = createPublisher({ ready: async () => {}, siteDir: path.join(dataDir, 'site'), dataDir, pull: async () => { throw new Error('cannot read the site'); }, deploy: async () => { deployed = true; } });
  await assert.rejects(pub.publish([{ key: 'k', html: '<head></head>' }]), /cannot read the site/);
  assert.equal(deployed, false);
  assert.equal(pub.has('k'), false, 'no link is remembered for a page that never went online');
});

test('a new ticket link starts with its row and seat, and keeps a random part', async () => {
  const { createPublisher, slugOf } = require('../src/publish');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-seat-'));
  fs.mkdirSync(path.join(root, 'site', 'public'), { recursive: true });
  const pub = createPublisher({ ready: async () => {}, siteDir: path.join(root, 'site'), dataDir: path.join(root, 'data'), pull: async () => {}, deploy: async () => {} });
  const [url] = await pub.publish([{ key: '9-0', html: '<html><head></head></html>', label: 'row A seat 4' }]);
  assert.match(url, /\/row-a-seat-4-[0-9a-f]{32}\/$/);
  assert.equal(pub.url('9-0'), url, 'the same ticket keeps its link');
  assert.equal(slugOf('row LL seat 13'), 'row-ll-seat-13');
  assert.equal(slugOf(''), '');
});

test('a sign-in that cannot reach the site starts a new sign-in when the person pressed Share', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-pub-'));
  const asked = [];
  const denied = Object.assign(new Error('cannot reach the site'), { auth: true });
  const pub = createPublisher({ siteDir: path.join(dataDir, 'site'), dataDir, ready: async (o) => { asked.push(Boolean(o.again)); if (o.again) throw new Error('Setting up again'); }, pull: async () => { throw denied; }, deploy: async () => {} });
  await assert.rejects(pub.publish([{ key: 'k', html: '<head></head>' }], { interactive: true }), /Setting up again/);
  await assert.rejects(pub.publish([{ key: 'k', html: '<head></head>' }]), /cannot reach the site/);
  assert.deepEqual(asked, [false, true, false]);
});

test('signing in opens a new sign-in and then checks that the account reaches the ticket site', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-publish-'));
  const did = [];
  let denied = false;
  const publisher = createPublisher({ siteDir: path.join(root, 'site'), dataDir: path.join(root, 'data'),
    ready: async (o) => { did.push(o); return 'firebase.exe'; }, pull: async () => { if (denied) throw new Error('Cannot read the ticket site (403)'); did.push('pull'); },
    deploy: async () => { did.push('deploy'); } });
  await publisher.signIn();
  assert.deepEqual(did, [{ interactive: true, again: true, wait: true }, 'pull']);   // nothing is published
  denied = true;
  await assert.rejects(publisher.signIn(), /403/);
});

const crypto = require('node:crypto');
const privateKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
const keyText = (more = {}) => JSON.stringify({ type: 'service_account', project_id: 'tickets-3637b', client_email: 'links@tickets-3637b.iam.gserviceaccount.com', private_key: privateKey, ...more });

function keyed({ denied = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-key-'));
  const did = { ready: [], pull: [], deploy: [] };
  const state = { denied };
  const make = () => createPublisher({ siteDir: path.join(root, 'site'), dataDir: path.join(root, 'data'), siteUrl: 'https://example.test',
    ready: async (o) => { did.ready.push(o); return 'firebase.exe'; },
    pull: async (o) => { did.pull.push(o.key?.client_email); if (state.denied) throw Object.assign(new Error('403'), { auth: true }); },
    deploy: async (dir, project, exe, env) => { did.deploy.push(env); } });
  return { dataDir: path.join(root, 'data'), did, state, make, publisher: make() };
}

test('a chosen key file is checked against the site, kept, and used to publish without any sign-in', async () => {
  const { publisher, did, dataDir, make } = keyed();
  assert.equal(publisher.keyInfo(), null);
  assert.deepEqual(await publisher.useKey(keyText()), { email: 'links@tickets-3637b.iam.gserviceaccount.com' });
  assert.equal(did.pull[0], 'links@tickets-3637b.iam.gserviceaccount.com');
  assert.deepEqual(make().keyInfo(), { email: 'links@tickets-3637b.iam.gserviceaccount.com' });   // still there after a restart
  await publisher.publish([{ key: '1-0', html: '<head></head>' }], { interactive: true });
  assert.deepEqual(did.ready.at(-1), { interactive: true, keyed: true });
  assert.equal(did.deploy[0].GOOGLE_APPLICATION_CREDENTIALS, path.join(dataDir, 'ticket-key.json'));
  assert.ok(did.deploy[0].XDG_CONFIG_HOME.startsWith(dataDir), 'a Google sign-in on this PC must not take over');
  publisher.removeKey();
  assert.equal(publisher.keyInfo(), null);
});

test('a wrong file or a key without access is refused and not kept', async () => {
  const { publisher, state } = keyed({ denied: true });
  await assert.rejects(publisher.useKey('not json'), /not a service account key/);
  await assert.rejects(publisher.useKey(keyText({ type: 'authorized_user' })), /not a service account key/);
  await assert.rejects(publisher.useKey(keyText({ project_id: 'other' })), /other/);
  await assert.rejects(publisher.useKey(keyText()), /Firebase Hosting Admin/);
  assert.equal(publisher.keyInfo(), null);
  state.denied = false;
});
