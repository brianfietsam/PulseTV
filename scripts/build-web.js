'use strict';
require('../server/env');   // PRIMETV_* settings (PULSETV_* and LUXXETV_* still accepted)
// Builds the PrimeTV web app for Firebase Hosting into dist-web/:
//   - the same UI as the server's own page (public/), switched to cloud mode
//   - hls.js under /vendor
//   - the server installer + update feed under /downloads/server (from dist/ or PRIMETV_INSTALLER_DIR)
//   - the Android TV app + its update feed under /downloads/android (from dist-android/ or PRIMETV_ANDROID_DIR,
//     made by scripts/android-feed.js); PrimeTV-AndroidTV.apk is the newest one under a fixed name (<site>/tv)
//   - version.json (shown by the deploy workflows' smoke test)
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const OUT = path.resolve(process.env.PRIMETV_WEB_OUT || path.join(ROOT, 'dist-web'));
const INSTALLERS = path.resolve(process.env.PRIMETV_INSTALLER_DIR || path.join(ROOT, 'dist'));
const ANDROID = path.resolve(process.env.PRIMETV_ANDROID_DIR || path.join(ROOT, 'dist-android'));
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
} else if (process.env.PRIMETV_REQUIRE_INSTALLER) {
  throw new Error(`No installer found in ${INSTALLERS} (run npm run dist first)`);
}

// Android TV app + its update feed (read by the app itself, see android/.../AppUpdater.kt).
let tvApp = null;
const feed = path.join(ANDROID, 'latest.json');
if (fs.existsSync(feed)) {
  const f = JSON.parse(fs.readFileSync(feed, 'utf8'));
  const apk = path.join(ANDROID, String(f.file || ''));
  if (!f.file || path.basename(f.file) !== f.file || !fs.existsSync(apk)) throw new Error(`android latest.json points at ${f.file}, which is not in ${ANDROID}`);
  if (!Number.isInteger(f.versionCode) || !/^[0-9a-f]{64}$/.test(f.sha256 || '')) throw new Error('android latest.json needs versionCode and sha256');
  const out = path.join(OUT, 'downloads', 'android');
  fs.mkdirSync(out, { recursive: true });
  fs.copyFileSync(apk, path.join(out, f.file));
  fs.copyFileSync(apk, path.join(out, 'PrimeTV-AndroidTV.apk'));
  fs.copyFileSync(feed, path.join(out, 'latest.json'));
  tvApp = { versionName: f.versionName, versionCode: f.versionCode, file: f.file, bytes: f.bytes };
} else if (process.env.PRIMETV_REQUIRE_ANDROID) {
  throw new Error(`No Android TV app found in ${ANDROID} (run scripts/android-feed.js first)`);
}

const info = {
  version: pkg.version, commit: commit.slice(0, 7), buildDate: new Date().toISOString(),
  environment: process.env.PRIMETV_ENV || 'Development', installer, tvApp,
};
fs.writeFileSync(path.join(OUT, 'version.json'), JSON.stringify(info, null, 2) + '\n');
console.log(`web app built in ${path.relative(ROOT, OUT) || OUT}`, info);
