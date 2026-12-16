'use strict';
// The LuxxeTV -> PulseTV (2.4.0) and PulseTV -> PrimeTV (2.7.0) renames must not break existing installs:
//   - PULSETV_* and LUXXETV_* environment settings keep working (PRIMETV_* wins, then PULSETV_*)
//   - a PC that already records into Videos/PulseTV or Videos/LuxxeTV keeps that folder
//   - a headless server keeps its <home>/PulseTV or <home>/LuxxeTV data folder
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

ok(run(website, { PRIMETV_WEBSITE: 'https://new.example' }) === 'https://new.example', 'PRIMETV_WEBSITE sets the web app');
ok(run(website, { PULSETV_WEBSITE: 'https://pulse.example' }) === 'https://pulse.example', 'PULSETV_WEBSITE from before the PrimeTV rename still sets the web app');
ok(run(website, { LUXXETV_WEBSITE: 'https://old.example' }) === 'https://old.example', 'LUXXETV_WEBSITE from before the PulseTV rename still sets the web app');
ok(run(website, { LUXXETV_WEBSITE: 'https://old.example', PULSETV_WEBSITE: 'https://pulse.example', PRIMETV_WEBSITE: 'https://new.example' }) === 'https://new.example', 'PRIMETV_ wins over PULSETV_ and LUXXETV_');
ok(run(website, { LUXXETV_WEBSITE: 'https://old.example', PULSETV_WEBSITE: 'https://pulse.example' }) === 'https://pulse.example', 'PULSETV_ wins over LUXXETV_');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'primetv-rename-'));
try {
  const dirs = "const { DEFAULTS } = require('./server/config'); process.stdout.write(JSON.stringify([DEFAULTS.recordDir, DEFAULTS.downloadDir]))";
  const env = { HOME: home, USERPROFILE: home };
  const videos = (n) => [path.join(home, 'Videos', n), path.join(home, 'Videos', n + ' Downloads')];
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  ok(same(JSON.parse(run(dirs, env)), videos('PrimeTV')), 'a new PC records into Videos/PrimeTV');
  videos('LuxxeTV').forEach((d) => fs.mkdirSync(d, { recursive: true }));
  ok(same(JSON.parse(run(dirs, env)), videos('LuxxeTV')), 'a PC that recorded before 2.4.0 keeps Videos/LuxxeTV');
  videos('PulseTV').forEach((d) => fs.mkdirSync(d, { recursive: true }));
  ok(same(JSON.parse(run(dirs, env)), videos('PulseTV')), 'a PC that recorded as PulseTV keeps Videos/PulseTV');

  // Headless data folder: the same rule standalone.js uses, run against a temporary home.
  const src = fs.readFileSync(path.join(ROOT, 'server', 'standalone.js'), 'utf8');
  const rule = src.match(/^const legacy = .*$/m)[0] + '\n' + src.match(/^const dataDir = .*$/m)[0];
  const dataDir = () => run(`const fs = require('fs'), path = require('path'), home = ${JSON.stringify(home)};\n${rule}\nprocess.stdout.write(dataDir)`, {});
  ok(dataDir() === path.join(home, 'PrimeTV'), 'a new headless server keeps its data in <home>/PrimeTV');
  const config = (n) => { fs.mkdirSync(path.join(home, n), { recursive: true }); fs.writeFileSync(path.join(home, n, 'config.json'), '{}'); };
  config('LuxxeTV');
  ok(dataDir() === path.join(home, 'LuxxeTV'), 'a headless server from before 2.4.0 keeps <home>/LuxxeTV');
  config('PulseTV');
  ok(dataDir() === path.join(home, 'PulseTV'), 'a headless server set up as PulseTV keeps <home>/PulseTV');
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}

// Nothing user-facing still says LuxxeTV or PulseTV (internal ids kept on purpose are listed in README).
const shown = ['public/index.html', 'public/offline.html', 'public/manifest.webmanifest', 'public/app.js', 'public/remote.js', 'public/browse.js',
  'public/vod.js', 'public/shows.js', 'public/tv.js', 'electron/main.js', 'android/app/src/main/res/values/strings.xml'];
const left = shown.filter((f) => /LuxxeTV|PulseTV(?!Native|-AndroidTV\/)|>Pulse</.test(fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')));
ok(left.length === 0, `no old name left in the UI${left.length ? ': ' + left.join(', ') : ''}`);

console.log(failed ? `${failed} FAILED` : 'ALL PASSED');
process.exit(failed ? 1 : 0);
