'use strict';
// Stamps commit + build date into build-info.json for packaged builds (shown in Settings → About).
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

let commit = process.env.GITHUB_SHA || '';
if (!commit) { try { commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { commit = 'unknown'; } }
// LUXXETV_WEBSITE: the web app this build talks to and updates from (e.g. https://luxxetv-dev.web.app).
// LUXXETV_ENV: shown in Settings → About (Development / Production).
const website = (process.env.LUXXETV_WEBSITE || '').trim().replace(/\/+$/, '');
if (website && !/^https:\/\//.test(website)) { console.error('LUXXETV_WEBSITE must be an https:// address'); process.exit(1); }
const info = { commit: commit.slice(0, 7), buildDate: new Date().toISOString(), website, environment: process.env.LUXXETV_ENV || '' };
if (!info.environment) delete info.environment;
fs.writeFileSync(path.join(__dirname, '..', 'build-info.json'), JSON.stringify(info, null, 2) + '\n');
console.log('build-info.json', info);
