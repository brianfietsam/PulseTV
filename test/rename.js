'use strict';
// The LuxxeTV -> PulseTV rename must not break existing installs:
//   - LUXXETV_* environment settings keep working (PULSETV_* wins when both are set)
//   - a PC that already records into Videos/LuxxeTV keeps that folder
//   - a headless server keeps its <home>/LuxxeTV data folder
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
let failed = 0;
const ok = (cond, msg) => { console.log(`${cond ? 'ok ' : 'NOT OK'} - ${msg}`); if (!cond) failed++; };

// Runs a snippet in a fresh node with only the given environment (plus PATH).
const run = (code, env) => execFileSync(process.execPath, ['-e', code], {
  cwd: ROOT, encoding: 'utf8', env: { PATH: process.env.PATH, ...env },
}).trim();
const website = "process.stdout.write(require('./server/version').buildInfo().website)";

ok(run(website, { LUXXETV_WEBSITE: 'https://old.example' }) === 'https://old.example', 'LUXXETV_WEBSITE from before the rename still sets the web app');
ok(run(website, { PULSETV_WEBSITE: 'https://new.example' }) === 'https://new.example', 'PULSETV_WEBSITE sets the web app');
ok(run(website, { LUXXETV_WEBSITE: 'https://old.example', PULSETV_WEBSITE: 'https://new.example' }) === 'https://new.example', 'PULSETV_ wins over LUXXETV_');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsetv-rename-'));
try {
  const dirs = "const { DEFAULTS } = require('./server/config'); process.stdout.write(JSON.stringify([DEFAULTS.recordDir, DEFAULTS.downloadDir]))";
  const env = { HOME: home, USERPROFILE: home };
  let [rec, dl] = JSON.parse(run(dirs, env));
  ok(rec === path.join(home, 'Videos', 'PulseTV') && dl === path.join(home, 'Videos', 'PulseTV Downloads'), 'a new PC records into Videos/PulseTV');
  fs.mkdirSync(path.join(home, 'Videos', 'LuxxeTV'), { recursive: true });
  fs.mkdirSync(path.join(home, 'Videos', 'LuxxeTV Downloads'), { recursive: true });
  [rec, dl] = JSON.parse(run(dirs, env));
  ok(rec === path.join(home, 'Videos', 'LuxxeTV') && dl === path.join(home, 'Videos', 'LuxxeTV Downloads'), 'a PC that recorded before the rename keeps Videos/LuxxeTV');

  // Headless data folder: standalone.js picks it before starting; check the same rule it uses.
  const src = fs.readFileSync(path.join(ROOT, 'server', 'standalone.js'), 'utf8');
  ok(/legacy = path\.join\(home, 'LuxxeTV'\)/.test(src) && /existsSync\(path\.join\(legacy, 'config\.json'\)\) \? legacy : path\.join\(home, 'PulseTV'\)/.test(src),
    'a headless server keeps its LuxxeTV data folder when it has a config');
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}

// Nothing user-facing still says LuxxeTV (internal ids kept on purpose are listed in README).
const shown = ['public/index.html', 'public/offline.html', 'public/manifest.webmanifest', 'public/app.js', 'public/remote.js', 'public/browse.js', 'public/vod.js', 'public/shows.js', 'electron/main.js'];
const left = shown.filter((f) => /LuxxeTV/.test(fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/^\s*\/\/.*$/gm, '')));
ok(left.length === 0, `no LuxxeTV left in the UI${left.length ? ': ' + left.join(', ') : ''}`);

console.log(failed ? `${failed} FAILED` : 'ALL PASSED');
process.exit(failed ? 1 : 0);
