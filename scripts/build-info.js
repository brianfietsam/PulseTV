'use strict';
require('../server/env');   // PRIMETV_* settings (PULSETV_* and LUXXETV_* still accepted)
// Stamps commit + build date into build-info.json for packaged builds (shown in Settings → About).
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

let commit = process.env.GITHUB_SHA || '';
if (!commit) { try { commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { commit = 'unknown'; } }
// PRIMETV_WEBSITE: the web app this build talks to and updates from (e.g. https://primetv.web.app).
// PRIMETV_ENV: shown in Settings → About (e.g. Production).
const website = (process.env.PRIMETV_WEBSITE || '').trim().replace(/\/+$/, '');
if (website && !/^https:\/\//.test(website)) { console.error('PRIMETV_WEBSITE must be an https:// address'); process.exit(1); }
const info = { commit: commit.slice(0, 7), buildDate: new Date().toISOString(), website, environment: process.env.PRIMETV_ENV || '' };
if (!info.environment) delete info.environment;
fs.writeFileSync(path.join(__dirname, '..', 'build-info.json'), JSON.stringify(info, null, 2) + '\n');
console.log('build-info.json', info);
