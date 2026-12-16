'use strict';
require('./env');   // PRIMETV_* settings (PULSETV_* and LUXXETV_* still accepted)
// Headless PrimeTV Server: `npm run serve` (Linux, a NAS, a VM, Docker...).
// Data dir: PRIMETV_DATA, port: PORT, web app: PRIMETV_WEBSITE (else the one baked into the build).
// Auto-update applies to the Windows app; a headless server reports new versions in the web app.
const path = require('path');
const os = require('os');
const { start } = require('./index');

const fs = require('fs');
const home = process.env.APPDATA || os.homedir();
// Installs from before a rename keep their data folder: <home>/PulseTV (2.4.0 to 2.6.x) or <home>/LuxxeTV.
const legacy = ['PulseTV', 'LuxxeTV'].map((n) => path.join(home, n)).find((d) => fs.existsSync(path.join(d, 'config.json')));
const dataDir = process.env.PRIMETV_DATA || legacy || path.join(home, 'PrimeTV');
start({ dataDir, port: process.env.PORT ? +process.env.PORT : undefined }).then((s) => {
  console.log(`PrimeTV Server listening on port ${s.port}  (data: ${dataDir})`);
  const nets = Object.values(os.networkInterfaces()).flat().filter((n) => n.family === 'IPv4' && !n.internal);
  nets.forEach((n) => console.log(`  on your network: http://${n.address}:${s.port}/`));

  let shownUrl = '';
  s.tunnel.on('status', (t) => {
    if (t.state === 'online' && t.url !== shownUrl) { shownUrl = t.url; console.log(`  remote access: ${t.url} (${t.detail})`); }
    if (t.state === 'error') console.log(`  remote access problem: ${t.error}`);
  });

  // First run without a tray icon: print a pairing code so the owner can link the web app.
  const offer = setInterval(async () => {
    const c = s.remote.status();
    if (c.state === 'off') { clearInterval(offer); console.log('  web app: not linked (set PRIMETV_WEBSITE or the web app address in settings)'); return; }
    if (c.state !== 'online' || !s.tunnel.url()) return;
    clearInterval(offer);
    if (c.members.length) { console.log(`  web app: ${c.website} (${c.members.length} paired account${c.members.length > 1 ? 's' : ''})`); return; }
    try {
      const p = await s.remote.createPairing('admin');
      console.log(`\n  Pair this server: open ${c.website}, sign in and enter code  ${p.code}  (valid 15 minutes).`);
      console.log(`  Need a new code later? Open http://localhost:${s.port}/ → settings → remote access.\n`);
    } catch (e) { console.log('  could not make a pairing code:', e.message); }
  }, 2000);
  offer.unref();

  const quit = async () => { clearInterval(offer); await s.shutdown(); process.exit(0); };
  process.on('SIGINT', quit); process.on('SIGTERM', quit);
}).catch((e) => { console.error(e); process.exit(1); });
