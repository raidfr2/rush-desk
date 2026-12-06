'use strict';
// Packs the app into one RushDesk.exe: join the source into one script, put it inside a copy of Node, mark it as a window app.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

function bundle(srcDir, entry, version = '0.0.0') {
  const modules = fs.readdirSync(srcDir).filter((f) => f.endsWith('.js'))
    .map((f) => `${JSON.stringify('./' + f.slice(0, -3))}: function (module, exports, require) {\n${fs.readFileSync(path.join(srcDir, f), 'utf8')}\n}`);
  return `'use strict';
globalThis.__RD_VERSION = ${JSON.stringify(version)};
const __modules = {
${modules.join(',\n')}
};
const __cache = {};
function __load(name) {
  if (!name.startsWith('./')) return require(name);
  if (!__cache[name]) {
    const module = (__cache[name] = { exports: {} });
    __modules[name](module, module.exports, __load);
  }
  return __cache[name].exports;
}
__load(${JSON.stringify('./' + entry)});
`;
}

/** Node's own exe is a console program with a signature that no longer holds once we add to it. */
function asWindowApp(exe) {
  const fail = () => { throw new Error('not a Windows program (64-bit)'); };
  if (exe.length < 64 || exe.readUInt16LE(0) !== 0x5a4d) fail();
  const pe = exe.readUInt32LE(60);
  if (pe + 24 + 152 > exe.length || exe.readUInt32LE(pe) !== 0x4550 || exe.readUInt16LE(pe + 24) !== 0x20b) fail();
  const out = Buffer.from(exe);
  const optional = pe + 24;
  out.writeUInt16LE(2, optional + 68);                 // subsystem: window, so no black console
  const at = out.readUInt32LE(optional + 144);
  const size = out.readUInt32LE(optional + 148);
  out.writeUInt32LE(0, optional + 144);
  out.writeUInt32LE(0, optional + 148);
  return at && at + size >= out.length ? out.subarray(0, at) : out;
}

async function build() {
  const root = __dirname;
  const work = path.join(root, 'build');
  // RD_OUT lets a rebuild be staged beside a running copy instead of overwriting the locked exe.
  const target = process.env.RD_OUT ? path.resolve(root, process.env.RD_OUT) : path.join(root, 'RushDesk.exe');
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(path.join(work, 'bundle.js'), bundle(path.join(root, 'src'), 'main', require('./package.json').version));
  fs.writeFileSync(path.join(work, 'sea-config.json'), JSON.stringify({
    main: 'build/bundle.js', output: 'build/sea.blob', disableExperimentalSEAWarning: true, assets: { 'ui.html': 'ui/index.html' },
  }));
  execFileSync(process.execPath, ['--experimental-sea-config', 'build/sea-config.json'], { cwd: root, stdio: 'inherit' });
  fs.writeFileSync(target, asWindowApp(fs.readFileSync(process.execPath)));
  const { inject } = require('postject');
  await inject(target, 'NODE_SEA_BLOB', fs.readFileSync(path.join(work, 'sea.blob')), { sentinelFuse: FUSE });
  console.log('built', target, Math.round(fs.statSync(target).size / 1048576) + ' MB');
}

module.exports = { bundle, asWindowApp };
if (require.main === module) build().catch((e) => { console.error(e.message); process.exit(1); });
