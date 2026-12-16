'use strict';
require('../server/env');   // PRIMETV_* settings (PULSETV_* and LUXXETV_* still accepted)
// Builds the Windows installer (npm run dist) with NSIS 3.12.
//
// Why: electron-builder's default NSIS (3.0.4.1, 2019) produced installers that crashed at random
// with 0xC0000005 within ~2 s on Windows Server 2025 / Windows 11 24H2. electron-builder 26 ships a
// NSIS 3.12 bundle (toolsets.nsis "1.2.1"), but on Windows it runs makensis through makensis.cmd,
// and cmd.exe re-parses the forwarded arguments ("unterminated string parsing line"). So we fetch
// the same bundle, verify it against electron-builder's pinned checksum, and point the documented
// ELECTRON_BUILDER_NSIS_DIR override at its windows\ folder: electron-builder then runs
// windows\Bin\makensis.exe directly with NSISDIR set.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const pkg = require('../package.json');
const TOOLSET = (pkg.build && pkg.build.toolsets && pkg.build.toolsets.nsis) || '0.0.0';
const FILE = 'nsis-bundle-3.12.tar.gz';

function pinnedChecksum() {
  const { nsisChecksums } = require('app-builder-lib/out/toolsets/windows.js');
  const sum = nsisChecksums[TOOLSET] && nsisChecksums[TOOLSET][FILE];
  if (!sum) throw new Error(`electron-builder has no checksum for NSIS toolset ${TOOLSET} / ${FILE}`);
  return sum;
}

async function prepareNsis() {
  const cache = path.join(ROOT, '.cache', `nsis@${TOOLSET}`);
  const dir = path.join(cache, 'nsis-bundle', 'windows');
  const compiler = path.join(dir, 'Bin', 'makensis.exe');
  const elevate = path.join(dir, 'elevate.exe');
  if (fs.existsSync(compiler) && fs.existsSync(elevate)) return dir;
  const want = pinnedChecksum();
  const url = `https://github.com/electron-userland/electron-builder-binaries/releases/download/nsis@${TOOLSET}/${FILE}`;
  console.log(`downloading NSIS bundle ${url}`);
  const r = await fetch(url, { redirect: 'follow' });
  if (!r.ok) throw new Error(`NSIS bundle download failed: HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  const got = crypto.createHash('sha256').update(buf).digest('hex');
  if (got !== want) throw new Error(`NSIS bundle checksum mismatch: got ${got}, expected ${want}`);
  fs.rmSync(cache, { recursive: true, force: true });
  fs.mkdirSync(cache, { recursive: true });
  const archive = path.join(cache, FILE);
  fs.writeFileSync(archive, buf);
  const t = spawnSync('tar', ['-xzf', archive, '-C', cache], { stdio: 'inherit' });   // tar ships with Windows 10+
  if (t.status !== 0) throw new Error('could not extract the NSIS bundle (tar failed)');
  if (!fs.existsSync(compiler)) throw new Error(`makensis.exe missing from the NSIS bundle at ${compiler}`);
  // electron-builder looks for its UAC helper next to the override; the bundle keeps it one level up.
  const bundled = path.join(cache, 'nsis-bundle', 'elevate.exe');
  if (!fs.existsSync(bundled)) throw new Error(`elevate.exe missing from the NSIS bundle at ${bundled}`);
  fs.copyFileSync(bundled, elevate);
  return dir;
}

(async () => {
  const env = { ...process.env };
  if (process.platform === 'win32' && TOOLSET !== '0.0.0' && !env.ELECTRON_BUILDER_NSIS_DIR) {
    const dir = await prepareNsis();
    env.ELECTRON_BUILDER_NSIS_DIR = dir;              // -> windows\Bin\makensis.exe, NSISDIR=windows
    env.ELECTRON_BUILDER_NSIS_RESOURCES_DIR = dir;    // -> windows\Plugins
    console.log(`using NSIS from ${dir}`);
  }
  const cli = require.resolve('electron-builder/cli.js');
  const args = process.argv.slice(2).length ? process.argv.slice(2) : ['--win', '--publish', 'never'];
  const r = spawnSync(process.execPath, [cli, ...args], { stdio: 'inherit', env, cwd: ROOT });
  process.exit(r.status === null ? 1 : r.status);
})().catch((e) => { console.error(e.message || e); process.exit(1); });
