'use strict';
require('../server/env');   // PULSETV_* settings (LUXXETV_* still accepted)
// Builds the PulseTV web app for Firebase Hosting into dist-web/:
//   - the same UI as the server's own page (public/), switched to cloud mode
//   - hls.js under /vendor
//   - the server installer + update feed under /downloads/server (from dist/ or PULSETV_INSTALLER_DIR)
//   - version.json (shown by the deploy workflows' smoke test)
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const OUT = path.resolve(process.env.PULSETV_WEB_OUT || path.join(ROOT, 'dist-web'));
const INSTALLERS = path.resolve(process.env.PULSETV_INSTALLER_DIR || path.join(ROOT, 'dist'));
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

let commit = process.env.GITHUB_SHA || '';
if (!commit) { try { commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(); } catch { commit = 'unknown'; } }

fs.rmSync(OUT, { recursive: true, force: true });
fs.cpSync(path.join(ROOT, 'public'), OUT, { recursive: true });
fs.mkdirSync(path.join(OUT, 'vendor'), { recursive: true });
fs.copyFileSync(path.join(path.dirname(require.resolve('hls.js/package.json')), 'dist', 'hls.min.js'), path.join(OUT, 'vendor', 'hls.min.js'));
fs.writeFileSync(path.join(OUT, 'mode.js'), "window.PULSE_MODE = 'cloud';\n");

// Installer + electron-updater feed. Only the newest installer is published (each is ~100 MB).
const dl = path.join(OUT, 'downloads', 'server');
fs.mkdirSync(dl, { recursive: true });
let installer = null;
const yml = path.join(INSTALLERS, 'latest.yml');
if (fs.existsSync(yml)) {
  const text = fs.readFileSync(yml, 'utf8');
  const file = (/^path:\s*['"]?(.+?)['"]?\s*$/m.exec(text) || [])[1];
  const version = (/^version:\s*['"]?(.+?)['"]?\s*$/m.exec(text) || [])[1];
  if (!file || !fs.existsSync(path.join(INSTALLERS, file))) throw new Error(`latest.yml points at ${file}, which is not in ${INSTALLERS}`);
  if (version !== pkg.version) throw new Error(`Installer version ${version} does not match package.json ${pkg.version}`);
  for (const f of [file, file + '.blockmap', 'latest.yml']) {
    if (fs.existsSync(path.join(INSTALLERS, f))) fs.copyFileSync(path.join(INSTALLERS, f), path.join(dl, f));
  }
  installer = { file, version, bytes: fs.statSync(path.join(INSTALLERS, file)).size };
} else if (process.env.PULSETV_REQUIRE_INSTALLER) {
  throw new Error(`No installer found in ${INSTALLERS} (run npm run dist first)`);
}

const info = {
  version: pkg.version, commit: commit.slice(0, 7), buildDate: new Date().toISOString(),
  environment: process.env.PULSETV_ENV || 'Development', installer,
};
fs.writeFileSync(path.join(OUT, 'version.json'), JSON.stringify(info, null, 2) + '\n');
console.log(`web app built in ${path.relative(ROOT, OUT) || OUT}`, info);
