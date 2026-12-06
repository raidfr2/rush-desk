const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { createPublisher } = require('../src/publish');

function setup(deploy) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-publish-'));
  const siteDir = path.join(root, 'site');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(siteDir, { recursive: true });
  const calls = [];
  const publisher = createPublisher({ siteDir, dataDir, siteUrl: 'https://example.test', deploy: async (dir, project) => { calls.push({ dir, project }); if (deploy) await deploy(); } });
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
