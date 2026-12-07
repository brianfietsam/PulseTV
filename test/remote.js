'use strict';
// Remote access end to end: server ⇄ (mock) Firebase directory ⇄ the web app's own cloud-core.js.
// Requests from "the internet" carry X-Forwarded-For, exactly like requests through a tunnel.
// The website this build belongs to (build-info.json in a release), e.g. a custom domain.
const BUILD_SITE = 'https://primetv.example';
process.env.PULSETV_WEBSITE = BUILD_SITE;
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { startMockFirebase } = require('./mock-firebase');
const { startMock } = require('./mock-xtream');
const { findFfmpeg } = require('../server/ffmpeg');
const { parseQuickUrl, cleanUrl } = require('../server/tunnel');
const { parseLatestYml, cmpVersion } = require('../server/updater');
const PulseCloud = require('../public/cloud-core.js');
// The running version comes from package.json; "newer" is always one patch above it.
const VERSION = require('../package.json').version;
const NEXT = VERSION.replace(/(\d+)$/, (n) => String(+n + 1));

const ok = (c, m) => { if (!c) { console.error('FAIL:', m); process.exitCode = 1; } else console.log('ok  -', m); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
async function until(fn, ms = 10000) { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(100); } return null; }

(async () => {
  // ---- pure helpers ----
  ok(parseQuickUrl('2026-11-29T10:00:00Z INF |  https://calm-river-tide.trycloudflare.com  |') === 'https://calm-river-tide.trycloudflare.com', 'cloudflared quick tunnel address parsed');
  ok(parseQuickUrl('INF Starting tunnel') === null, 'no address in unrelated cloudflared output');
  ok(cleanUrl('tv.example.com/') === 'https://tv.example.com' && cleanUrl('') === '', 'public addresses normalised');
  const y = parseLatestYml("version: 2.1.0\nfiles:\n  - url: PulseTV-Server-Setup-2.1.0.exe\npath: PulseTV-Server-Setup-2.1.0.exe\nsha512: abc==\nreleaseDate: '2026-11-29T00:00:00.000Z'\n");
  ok(y.version === '2.1.0' && y.path === 'PulseTV-Server-Setup-2.1.0.exe' && y.sha512 === 'abc==', 'electron-builder latest.yml parsed');
  ok(cmpVersion('2.0.10', '2.0.9') > 0 && cmpVersion('2.0.0', '2.0.0') === 0 && cmpVersion('2.1.0-beta.1', '2.1.0') < 0 && cmpVersion('1.9.9', '2.0.0') < 0, 'semantic version comparison');

  // ---- set up: mock Firebase + provider, server linked to the mock website, "manual" tunnel ----
  const ff = findFfmpeg('');
  if (!ff) throw new Error('ffmpeg not found');
  const fb = await startMockFirebase();
  process.env.PULSETV_IDENTITY_BASE = fb.base;
  process.env.PULSETV_SECURETOKEN_BASE = fb.base;
  process.env.PULSETV_FIRESTORE_BASE = fb.base;
  process.env.PULSETV_TUNNEL_NOCHECK = '1';
  const xtreamPort = await freePort();
  const mock = await startMock(xtreamPort, ff.path);
  const { start } = require('../server');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ltv-remote-'));
  const dataDir = path.join(tmp, 'data');
  const port = await freePort();
  const pub = `http://localhost:${port}`;    // stands in for the tunnel's https:// address (a different host name than local requests)
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    port, recordDir: path.join(tmp, 'rec'),
    source: { type: 'xtream', server: `http://127.0.0.1:${xtreamPort}`, username: 'u', password: 'p' },
    remote: { tunnel: 'manual', publicUrl: pub, website: fb.base, serverName: 'Living room PC' },
  }));
  const app = await start({ dataDir, port });
  const NET = { 'X-Forwarded-For': '203.0.113.7' };            // through the tunnel
  const local = (u, o = {}) => fetch(`http://127.0.0.1:${port}` + u, { ...o, headers: { 'Content-Type': 'application/json', ...(o.headers || {}) } });
  const remote = (u, token, o = {}) => fetch(pub + u, { ...o, headers: { 'Content-Type': 'application/json', ...NET, ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(o.headers || {}) } });
  const tunnelFetch = (u, o = {}) => fetch(u, { ...o, headers: { ...(o.headers || {}), ...(u.startsWith(pub) ? NET : {}) } });

  // ---- registration in the directory ----
  const sid = await until(() => app.remote.serverId());
  const doc = await until(() => fb.data(`servers/${sid}`));
  ok(!!doc && doc.url === pub && doc.version === VERSION && doc.online === true && doc.name === 'Living room PC', 'server registers its address and version in the cloud directory');
  ok(JSON.parse(fs.readFileSync(path.join(dataDir, 'remote.json'), 'utf8')).identity.uid === sid, 'server identity saved for the next start');
  ok(!JSON.stringify(fb.data(`servers/${sid}`)).includes('mock-key') && !JSON.stringify(doc).includes('"p"'), 'directory entry holds no secrets');

  // ---- the internet without a session gets nothing ----
  ok((await remote('/api/channels')).status === 403, 'tunnel request without a session is refused (no password set)');
  ok((await remote('/')).status === 403, 'tunnel request for the page itself is refused');
  const ping = await (await remote('/api/remote/ping')).json();
  ok(ping.ok && ping.serverId === sid && ping.instance, 'health-check endpoint answers through the tunnel');
  ok((await remote('/api/remote')).status === 403, 'remote-access settings need a session');

  // ---- pairing ----
  const pr = await (await local('/api/remote/pairing', { method: 'POST', body: JSON.stringify({ role: 'admin' }) })).json();
  ok(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(pr.code) && pr.role === 'admin', 'local admin makes a pairing code: ' + pr.code);
  const code = pr.code.replace('-', '');
  ok(fb.data(`pairing/${code}`) && fb.data(`pairing/${code}`).serverId === sid, 'pairing code published to the directory');

  const user = (uid, email) => {
    const tok = fb.personToken(uid);
    return PulseCloud.create({ projectId: fb.projectId, user: { uid, email, name: email.split('@')[0] }, idToken: async () => tok, fetch: tunnelFetch, firestoreBase: fb.base });
  };
  const alice = user('alice', 'alice@example.com');
  let err = await alice.pair('ZZZZ-ZZZZ').catch((e) => e);
  ok(err instanceof Error && /not valid|expired/.test(err.message), 'unknown pairing code rejected by the directory');
  err = await alice.pair('AB').catch((e) => e);
  ok(err instanceof Error && /8 letters/.test(err.message), 'short code rejected before any lookup');
  const paired = await alice.pair(pr.code.toLowerCase());
  ok(paired.token && paired.server.id === sid && paired.member.role === 'admin', 'web app pairs with the code (case-insensitive)');
  ok(!fb.data(`pairing/${code}`), 'pairing code is single-use');
  ok((await until(() => (fb.data(`servers/${sid}`).members || []).includes('alice'))), 'member published to the directory');
  ok(JSON.stringify(fb.data('users/alice').servers) === JSON.stringify([sid]), 'server saved to the account');
  err = await user('mallory', 'm@example.com').pair(pr.code).catch((e) => e);
  ok(err instanceof Error, 'a used code cannot be used again');

  // ---- using the session through the tunnel ----
  const A = paired.token;
  const au = await (await remote('/api/auth', A)).json();
  ok(au.ok && au.kind === 'remote' && au.role === 'admin', 'session token accepted through the tunnel');
  const chans = await remote('/api/channels?q=test', A);
  ok(chans.status === 200 && (await chans.json()).total === 1, 'remote admin reads the channel list');
  ok((await remote('/api/channels', A.slice(0, -2) + 'xx')).status === 403, 'tampered session token refused');
  const list = await alice.listServers();
  ok(list.length === 1 && list[0].online && list[0].member && list[0].name === 'Living room PC' && list[0].version === VERSION, 'web app lists the server as online');

  // ---- a fresh session later (new device / expired token) ----
  const s2 = await alice.session(list[0]);
  ok(s2.token && s2.token !== A && s2.member.role === 'admin', 'new session opened from the account (no pairing code needed)');

  // ---- someone who is not a member ----
  const bob = user('bob', 'bob@example.com');
  err = await bob.session({ id: sid, url: pub }).catch((e) => e);
  ok(err instanceof Error && err.status === 403, 'an account that never paired gets no session');
  ok(!(await bob.listServers()).length, "a stranger's account lists no servers");
  // Bob tries to use Alice's identity: he cannot write her grant, so the server cannot confirm it.
  const ch = await (await remote('/api/remote/challenge', null, { method: 'POST' })).json();
  const forged = await remote('/api/remote/session', null, { method: 'POST', body: JSON.stringify({ uid: 'alice', nonce: ch.nonce }) });
  ok(forged.status === 401, 'session for another account without its grant is refused');
  const reuse = await remote('/api/remote/session', null, { method: 'POST', body: JSON.stringify({ uid: 'alice', nonce: ch.nonce }) });
  ok(reuse.status === 401, 'challenge nonces are single-use');
  ok(!fb.docs.has(`users/alice/grants/${sid}`) || fb.data(`users/alice/grants/${sid}`).nonce !== ch.nonce, "Alice's grant was never overwritten by Bob");

  // ---- viewer role ----
  const vc = await (await remote('/api/remote/pairing', A, { method: 'POST', body: JSON.stringify({ role: 'viewer' }) })).json();
  ok(vc.role === 'viewer', 'remote admin makes a viewer code');
  const carol = user('carol', 'carol@example.com');
  const cp = await carol.pair(vc.code);
  ok(cp.member.role === 'viewer', 'viewer paired');
  const C = cp.token;
  ok((await remote('/api/channels', C)).status === 200, 'viewer can browse channels');
  ok((await remote('/api/settings', C, { method: 'PUT', body: JSON.stringify({ ffmpegPath: '/tmp/evil' }) })).status === 403, 'viewer cannot change settings');
  ok((await remote('/api/share/1', C)).status === 403, 'viewer cannot copy provider links (they contain the provider login)');
  ok((await remote('/api/remote', C)).status === 403 && (await remote('/api/fs', C)).status === 403, 'viewer cannot manage remote access or browse server folders');
  ok((await remote('/api/update/install', C, { method: 'POST', body: '{}' })).status === 403, 'viewer cannot install updates');

  // ---- media through the tunnel: token on the playlist and on every segment ----
  const pl = await remote(`/live/2/index.m3u8?t=${encodeURIComponent(C)}`, null);   // channel 2: the mock's continuous stream
  const text = await pl.text();
  const seg = text.split('\n').filter((l) => /^seg_\d+\.ts\?t=/.test(l)).pop();   // newest segment, as a player would
  ok(pl.status === 200 && !!seg && !text.split('\n').some((l) => /^seg_\d+\.ts$/.test(l)), 'live playlist carries the token on every segment');
  const sr = await remote(`/live/2/${seg}`, null);
  const sbytes = (await sr.arrayBuffer()).byteLength;
  ok(sr.status === 200 && sbytes > 1000, `segment plays with the token (HTTP ${sr.status}, ${sbytes} bytes)`);
  ok((await remote(`/live/2/${seg.split('?')[0]}`, null)).status === 403, 'segment without the token refused');

  // ---- CORS for the web app only ----
  const pre = await fetch(pub + '/api/channels', { method: 'OPTIONS', headers: { ...NET, Origin: `https://${fb.projectId}.web.app`, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization' } });
  ok(pre.status === 204 && pre.headers.get('access-control-allow-origin') === `https://${fb.projectId}.web.app` && /authorization/i.test(pre.headers.get('access-control-allow-headers')), 'CORS preflight allowed for the web app');
  const prev = await fetch(pub + '/api/auth', { headers: { ...NET, Origin: `https://${fb.projectId}--pr12-abc.web.app` } });
  ok(prev.headers.get('access-control-allow-origin') === `https://${fb.projectId}--pr12-abc.web.app`, 'CORS allowed for Firebase preview channels');
  const evil = await fetch(pub + '/api/auth', { headers: { ...NET, Origin: 'https://evil.example' } });
  ok(!evil.headers.get('access-control-allow-origin'), 'CORS not granted to other sites');
  const site = await fetch(pub + '/api/auth', { headers: { ...NET, Origin: fb.base } });
  ok(site.headers.get('access-control-allow-origin') === fb.base, 'CORS allowed for the configured website');
  const baked = await fetch(pub + '/api/auth', { headers: { ...NET, Origin: BUILD_SITE } });
  ok(baked.headers.get('access-control-allow-origin') === BUILD_SITE, "CORS allowed for the build's own website (a custom domain) when settings name another");

  // ---- remote access settings through the API ----
  const rs = await (await remote('/api/remote', A)).json();
  ok(rs.cloud.state === 'online' && rs.tunnel.state === 'online' && rs.tunnel.url === pub && rs.cloud.members.length === 2, 'remote-access status for the admin');
  ok((await remote('/api/settings', A, { method: 'PUT', body: JSON.stringify({ remote: { tunnel: 'none' } }) })).status === 200 && app.tunnel.provider() === 'manual', 'generic settings cannot change remote access');
  ok(!JSON.stringify(await (await remote('/api/settings', A)).json()).includes('"remote"'), 'generic settings do not expose remote access');
  const badUrl = await remote('/api/remote/settings', A, { method: 'PUT', body: JSON.stringify({ tunnel: 'manual', publicUrl: 'http://insecure.example' }) });
  ok(badUrl.status === 400, 'a non-https public address is refused');
  const fsr = await (await remote('/api/fs?path=' + encodeURIComponent(tmp), A)).json();
  ok(fsr.path === path.resolve(tmp) && fsr.dirs.some((d) => d.name === 'data'), 'admin browses server folders for the folder picker');
  const tok = await remote('/api/remote/settings', A, { method: 'PUT', body: JSON.stringify({ cloudflareToken: 'secret-token-123', serverName: 'Den PC' }) });
  const tj = await tok.json();
  ok(tok.status === 200 && tj.settings.cloudflareTokenSet === true && !JSON.stringify(tj).includes('secret-token-123'), 'tunnel token saved but never sent back');
  ok(await until(() => (fb.data(`servers/${sid}`) || {}).name === 'Den PC'), 'renaming the server updates the directory');

  // ---- updates from the installer feed on the website ----
  fb.state.latestYml = '';
  let up = await (await remote('/api/update/check', A, { method: 'POST' })).json();
  ok(up.state === 'error' && /not been published|No server installer/.test(up.error), 'missing update feed reported');
  fb.state.latestYml = `version: ${NEXT}\npath: PulseTV-Server-Setup-${NEXT}.exe\nsha512: x\n`;
  up = await (await remote('/api/update/check', A, { method: 'POST' })).json();
  ok(up.available && up.latest === NEXT && up.mode === 'manual' && up.download === `${fb.base}/downloads/server/PulseTV-Server-Setup-${NEXT}.exe`, 'newer installer on the website detected (headless server: download link)');
  fb.state.latestYml = 'version: 1.9.0\npath: old.exe\n';
  up = await (await remote('/api/update/check', A, { method: 'POST' })).json();
  ok(!up.available && up.state === 'current', 'older installer on the website is ignored');
  const inst = await remote('/api/update/install', A, { method: 'POST', body: '{}' });
  ok(inst.status === 500 && /installer|No update/i.test((await inst.json()).error), 'headless server does not try to self-install');

  // ---- the Windows app shell: installs only when idle ----
  const calls = [];
  const fakeShell = { kind: 'electron', check: async () => { calls.push('check'); }, install: async () => { calls.push('install'); } };
  const { Updater } = require('../server/updater');
  let busy = 'a recording is running';
  const u = new Updater({ cfg: app.cfg, current: '2.0.0', website: () => fb.base, shell: fakeShell, busy: () => busy, log: () => {} });
  fb.state.latestYml = 'version: 2.0.1\npath: PulseTV-Server-Setup-2.0.1.exe\n';
  await u.check();
  ok(calls.join() === 'check' && u.status().state === 'downloading', 'Windows app downloads a newer version through electron-updater');
  u.event('downloaded', { version: '2.0.1' });
  await sleep(20);
  ok(!calls.includes('install') && u.status().waitingFor === 'a recording is running', 'update waits while a recording runs');
  ok(await u.install().catch((e) => e.message).then((m) => /Not now/.test(m)), 'install now refuses while busy (unless forced)');
  busy = '';
  await u.tick();
  ok(calls.includes('install'), 'update installs once the server is idle');
  app.cfg.update({ autoUpdate: false });
  const u2 = new Updater({ cfg: app.cfg, current: '2.0.0', website: () => fb.base, shell: fakeShell, busy: () => '', log: () => {} });
  calls.length = 0; await u2.check();
  ok(!calls.length && u2.status().available, 'automatic updates can be turned off');
  app.cfg.update({ autoUpdate: true });

  // ---- removing a member revokes at once ----
  const rm = await (await remote('/api/remote/members/carol', A, { method: 'DELETE' })).json();
  ok(rm.ok, 'admin removes a member');
  ok((await remote('/api/channels', C)).status === 403, "removed member's session stops working immediately");
  ok(await until(() => !(fb.data(`servers/${sid}`).members || []).includes('carol')), 'removed member dropped from the directory');
  const cl = await carol.listServers();
  ok(cl.length === 1 && cl[0].removed, "removed member's web app shows the server as removed");

  // ---- a flood of challenges cannot lock real users out ----
  for (let i = 0; i < 1100; i++) app.remote.challenge();
  ok(app.remote.nonces.size <= 1000, 'challenge store stays bounded under a flood');
  const s3 = await alice.session((await alice.listServers())[0]);
  ok(!!s3.token, 'a real sign-in still works right after a flood');

  // ---- pairing-code brute force is cut off ----
  const bf = await (await local('/api/remote/pairing', { method: 'POST', body: '{}' })).json();
  for (let i = 0; i < 5; i++) {
    const c2 = await (await remote('/api/remote/challenge', null, { method: 'POST' })).json();
    await remote('/api/remote/pair', null, { method: 'POST', body: JSON.stringify({ uid: 'bob', nonce: c2.nonce, code: 'AAAAAAAA' }) });
  }
  ok(!app.remote.status().pairing, 'pairing code withdrawn after 5 wrong guesses');
  ok((await remote('/api/remote/pair', null, { method: 'POST', body: JSON.stringify({ uid: 'bob', nonce: 'x', code: bf.code }) })).status === 429, 'repeated wrong codes are rate-limited');

  // ---- Anonymous sign-in turned off in Firebase (seen in the field as ADMIN_ONLY_OPERATION) ----
  fb.state.anonDisabled = true;
  const d2 = path.join(tmp, 'data-anon');
  const port2 = await freePort();
  fs.mkdirSync(d2, { recursive: true });
  fs.writeFileSync(path.join(d2, 'config.json'), JSON.stringify({ port: port2, remote: { tunnel: 'manual', publicUrl: `http://localhost:${port2}`, website: fb.base } }));
  const app2 = await start({ dataDir: d2, port: port2 });
  const L2 = (u, o = {}) => fetch(`http://127.0.0.1:${port2}` + u, { ...o, headers: { 'Content-Type': 'application/json', ...(o.headers || {}) } });
  const st2 = await until(async () => { const r = await (await L2('/api/remote')).json(); return r.cloud.state === 'error' && r.cloud; });
  ok(st2 && /Anonymous sign-in is turned off/.test(st2.error) && /Authentication → Sign-in method/.test(st2.error) && !/ADMIN_ONLY_OPERATION/.test(st2.error), 'ADMIN_ONLY_OPERATION explained: turn on Anonymous sign-in');
  const pc2 = await L2('/api/remote/pairing', { method: 'POST', body: '{"role":"admin"}' });
  ok(pc2.status === 503 && /Anonymous sign-in/.test((await pc2.json()).error), 'Generate Pairing Code refuses with the same explanation');
  fb.state.anonDisabled = false;
  const again = await (await L2('/api/remote/sync', { method: 'POST' })).json();
  ok(again.cloud.state === 'online' && !again.cloud.error, '"check again" links the server once Anonymous sign-in is on');
  const pc3 = await (await L2('/api/remote/pairing', { method: 'POST', body: '{"role":"admin"}' })).json();
  ok(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(pc3.code), 'a pairing code can then be generated');
  await app2.shutdown();

  // ---- going offline ----
  await app.shutdown();
  ok(fb.data(`servers/${sid}`).online === false, 'server marks itself offline when it stops');
  const off = await alice.listServers();
  ok(off[0] && off[0].online === false, 'web app shows the server as offline');

  mock.close(); fb.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(process.exitCode ? 'FAILED' : 'ALL PASSED');
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error(e); process.exit(1); });
