'use strict';
require('./env');   // PRIMETV_* settings (PULSETV_* and LUXXETV_* still accepted)
// Version / build details shown in Settings → About.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
let cached = null;

function buildInfo() {
  if (cached) return cached;
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  let file = {};
  try { file = JSON.parse(fs.readFileSync(path.join(ROOT, 'build-info.json'), 'utf8')); } catch { /* dev checkout */ }
  let commit = process.env.PRIMETV_COMMIT || file.commit || '';
  if (!commit) {
    try { commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim(); } catch { commit = 'unknown'; }
  }
  cached = {
    version: pkg.version,
    commit: commit.slice(0, 7),
    buildDate: file.buildDate || null,
    environment: process.env.PRIMETV_ENV || file.environment || (process.versions.electron ? 'Windows app' : 'Server'),
    // The PrimeTV web app this build belongs to: its Firebase directory and its installer/update feed.
    website: process.env.PRIMETV_WEBSITE || file.website || '',
  };
  return cached;
}

module.exports = { buildInfo };
