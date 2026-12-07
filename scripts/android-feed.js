'use strict';
// Packs a built Android TV APK with its update feed, for scripts/build-web.js to publish:
//   node scripts/android-feed.js <app.apk> [outDir=dist-android]
// writes  <outDir>/PulseTV-AndroidTV-<versionName>.apk
//         <outDir>/latest.json   { versionName, versionCode, file, sha256, bytes, commit, builtAt }
// The installed app reads <site>/downloads/android/latest.json, downloads the APK, checks the
// SHA-256 and that it is signed with the same key, then installs it (android/.../AppUpdater.kt).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

// android/version.properties is the one place the TV app's version is set (android/app/build.gradle.kts reads it too).
function tvVersion(file = path.join(ROOT, 'android', 'version.properties')) {
  const props = Object.fromEntries(fs.readFileSync(file, 'utf8').split(/\r?\n/)
    .map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => l.split('=').map((x) => x.trim())));
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(props.versionName || '');
  if (!m) throw new Error(`versionName in ${file} must be MAJOR.MINOR.PATCH`);
  const [maj, min, pat] = m.slice(1).map(Number);
  if (min > 99 || pat > 99) throw new Error('minor and patch must be below 100 (versionCode = major*10000 + minor*100 + patch)');
  return { versionName: props.versionName, versionCode: maj * 10000 + min * 100 + pat };
}

function pack(apk, outDir) {
  if (!fs.existsSync(apk)) throw new Error(`APK not found: ${apk}`);
  const { versionName, versionCode } = tvVersion();
  const bytes = fs.readFileSync(apk);
  if (bytes.subarray(0, 2).toString() !== 'PK') throw new Error(`${apk} is not an APK (zip)`);
  let commit = process.env.GITHUB_SHA || '';
  if (!commit) { try { commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(); } catch { commit = 'unknown'; } }
  fs.mkdirSync(outDir, { recursive: true });
  const file = `PulseTV-AndroidTV-${versionName}.apk`;
  fs.copyFileSync(apk, path.join(outDir, file));
  const feed = {
    versionName, versionCode, file,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.length, commit: commit.slice(0, 7), builtAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(outDir, 'latest.json'), JSON.stringify(feed, null, 2) + '\n');
  return feed;
}

if (require.main === module) {
  const [apk, out] = process.argv.slice(2);
  if (!apk) { console.error('usage: node scripts/android-feed.js <app.apk> [outDir]'); process.exit(2); }
  const feed = pack(path.resolve(apk), path.resolve(out || path.join(ROOT, 'dist-android')));
  console.log('android TV app packed', feed);
}

module.exports = { tvVersion, pack };
