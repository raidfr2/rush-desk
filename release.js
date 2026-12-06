'use strict';
// Publishes the current version: runs the tests, builds RushDesk.exe and uploads it as a GitHub release.
// Every installed copy picks it up by itself. Bump "version" in package.json first (npm version patch).
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { REPO } = require('./src/update');

const version = require('./package.json').version;
const tag = `v${version}`;
const out = path.join(__dirname, 'build', 'release', 'RushDesk.exe');   // built apart, so a running RushDesk.exe never blocks a release
const run = (cmd, args) => execFileSync(cmd, args, { cwd: __dirname, stdio: 'inherit', shell: cmd === 'npm' && process.platform === 'win32', env: { ...process.env, RD_OUT: out } });

const exists = (() => { try { execFileSync('gh', ['release', 'view', tag, '--repo', REPO], { stdio: 'ignore' }); return true; } catch { return false; } })();
if (exists) { console.error(`${tag} is already released on ${REPO}. Raise the version in package.json first.`); process.exit(1); }
run('npm', ['test']);
run('npm', ['run', 'build']);
run('gh', ['release', 'create', tag, out, '--repo', REPO, '--title', `Rush Desk ${version}`, '--notes', process.argv[2] || `Rush Desk ${version}`]);
console.log(`Released ${tag}. Installed copies update within 30 minutes of being open.`);
