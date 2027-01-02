'use strict';
// Browser test of the web app as deployed to Firebase Hosting (dist-web/, cloud mode):
// sign in (Firebase Auth stubbed) -> pair with a code -> guide loads from the server through its
// "tunnel" -> live playback with a tokenized stream -> settings panels -> folder picker -> sign out.
// Run: npm run build:web && node test/cloud-ui.js   (needs Playwright + Chromium)
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const { chromium } = require('playwright');
const { startMockFirebase } = require('./mock-firebase');
const { startMock } = require('./mock-xtream');
const { findFfmpeg } = require('../server/ffmpeg');

const ok = (c, m) => { if (!c) { console.error('FAIL:', m); process.exitCode = 1; } else console.log('ok  -', m); };
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const WEB = path.join(__dirname, '..', 'dist-web');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.yml': 'text/yaml' };

// Stand-in for the gstatic Firebase SDK modules: a signed-in-on-click Google account, or an anonymous TV.
const FAKE_APP = 'export function initializeApp(c) { return { options: c }; }';
const FAKE_AUTH = (token, tv = { uid: 'tv1', token: '' }) => `
const people = {
  person: () => ({ uid: 'dave', email: 'dave@example.com', displayName: 'Dave', isAnonymous: false, getIdToken: async () => ${JSON.stringify(token)} }),
  tv: () => ({ uid: ${JSON.stringify(tv.uid)}, email: null, displayName: null, isAnonymous: true, getIdToken: async () => ${JSON.stringify(tv.token)} }),
};
const mk = () => people[sessionStorage.getItem('fake-user') === 'tv' ? 'tv' : 'person']();
let user = sessionStorage.getItem('fake-user') ? mk() : null; const subs = [];   // persists like real Firebase Auth
const fire = () => subs.forEach((f) => f(user));
export function getAuth() { return { get currentUser() { return user; } }; }
export class GoogleAuthProvider {}
export function onAuthStateChanged(a, f) { subs.push(f); setTimeout(() => f(user), 0); return () => {}; }
export async function getRedirectResult() { return null; }
export async function signInWithPopup() { user = mk(); sessionStorage.setItem('fake-user', '1'); fire(); return { user }; }
export async function signInWithRedirect() {}
export async function signInAnonymously() { sessionStorage.setItem('fake-user', 'tv'); user = mk(); fire(); return { user }; }
export async function signInWithEmailAndPassword() { const e = new Error('bad'); e.code = 'auth/invalid-credential'; throw e; }
export async function createUserWithEmailAndPassword() {}
export async function sendPasswordResetEmail() {}
export async function signOut() { user = null; sessionStorage.removeItem('fake-user'); fire(); }
`;

(async () => {
  if (!fs.existsSync(path.join(WEB, 'mode.js'))) throw new Error('Run npm run build:web first');
  const ff = findFfmpeg('');
  const fb = await startMockFirebase();
  Object.assign(process.env, { PRIMETV_IDENTITY_BASE: fb.base, PRIMETV_SECURETOKEN_BASE: fb.base, PRIMETV_FIRESTORE_BASE: fb.base, PRIMETV_TUNNEL_NOCHECK: '1' });
  const xport = await freePort();
  const mock = await startMock(xport, ff.path);

  // static host for dist-web (plays Firebase Hosting), with the reserved init.json
  const site = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/__/firebase/init.json') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ apiKey: 'mock-key', projectId: fb.projectId, authDomain: 'x' })); }
    let f = path.join(WEB, decodeURIComponent(u.pathname === '/' ? '/index.html' : u.pathname));
    if (!f.startsWith(WEB) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream' });
    fs.createReadStream(f).pipe(res);
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  const siteUrl = `http://127.0.0.1:${site.address().port}`;
  process.env.PRIMETV_ALLOWED_ORIGINS = siteUrl;

  const { start } = require('../server');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ltv-ui-'));
  const dataDir = path.join(tmp, 'data');
  const port = await freePort();
  const pub = `http://localhost:${port}`;
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(tmp, 'media', 'Movies'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    port, recordDir: path.join(tmp, 'rec'), downloadDir: path.join(tmp, 'media'),
    source: { type: 'xtream', server: `http://127.0.0.1:${xport}`, username: 'u', password: 'p' },
    tmdbKey: 'testkey', tmdbBase: `http://127.0.0.1:${xport}/tmdb`,
    remote: { tunnel: 'manual', publicUrl: pub, website: fb.base, serverName: 'Test PC' },
  }));
  const app = await start({ dataDir, port });
  await new Promise((r) => { const t = setInterval(() => { if (app.remote.status().state === 'online') { clearInterval(t); r(); } }, 100); });
  const pair = await (await fetch(`http://127.0.0.1:${port}/api/remote/pairing`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"role":"admin"}' })).json();

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript((b) => { window.PULSE_FIRESTORE_BASE = b; }, fb.base);
  const tok = fb.personToken('dave');
  await page.route('https://www.gstatic.com/firebasejs/**', (route) => {
    const body = route.request().url().endsWith('firebase-auth.js') ? FAKE_AUTH(tok) : FAKE_APP;
    route.fulfill({ status: 200, contentType: 'text/javascript', headers: { 'Access-Control-Allow-Origin': '*' }, body });
  });
  // TMDB posters and backdrops: a flat placeholder (no internet in tests).
  await page.route('https://image.tmdb.org/**', (route) => route.fulfill({ status: 200, contentType: 'image/svg+xml',
    body: `<svg xmlns="http://www.w3.org/2000/svg" width="342" height="513"><rect width="100%" height="100%" fill="#${(route.request().url().length * 2654435761 % 0xffffff).toString(16).padStart(6, '0')}"/></svg>` }));
  // The tunnel: requests to the server's public address arrive "from the internet".
  await page.route(`${pub}/**`, (route) => route.continue({ headers: { ...route.request().headers(), 'x-forwarded-for': '198.51.100.9' } }));

  await page.goto(siteUrl + '/');
  await page.waitForSelector('#clSignin:not([hidden])');
  ok(await page.isVisible('#clGoogle'), 'cloud mode shows the sign-in screen');
  await page.fill('#clEmail', 'x@example.com'); await page.fill('#clPw', 'nope');
  await page.click('#clSignIn');
  await page.waitForFunction(() => /Wrong email or password/.test(document.querySelector('#clMsg').textContent));
  ok(true, 'email sign-in errors are explained');
  await page.click('#clGoogle');
  await page.waitForSelector('#clPair:not([hidden])');
  ok(true, 'a new account goes straight to pairing');
  ok(/not been published/.test(await page.textContent('#clDownload')), 'pairing screen explains the installer is not on the site yet');
  if (process.env.SHOT_DIR) { await page.setViewportSize({ width: 390, height: 780 }); await page.screenshot({ path: path.join(process.env.SHOT_DIR, 'pair-phone.png') }); await page.setViewportSize({ width: 1280, height: 800 }); }
  await page.fill('#clCode', 'WRONG123');
  await page.click('#clPairForm button.solid');
  await page.waitForFunction(() => /not valid|expired/.test(document.querySelector('#clMsg').textContent));
  ok(true, 'a wrong code is reported');
  await page.fill('#clCode', pair.code);
  await page.click('#clPairForm button.solid');
  await page.waitForSelector('#cloud', { state: 'hidden' });
  ok(true, 'pairing opens the app');
  await page.waitForFunction(() => document.querySelector('#rows .empty, #rows .grow'), null, { timeout: 30000 });
  await page.fill('#gq', 'test');   // search: the first category in the mock has no guide data
  await page.waitForSelector('.grow .chan', { timeout: 30000 });
  ok((await page.textContent('#rows')).includes('Test Pattern HD'), 'the guide loads from the server through the tunnel');

  // Phone (portrait): categories sit behind a button and open as a vertical list.
  await page.setViewportSize({ width: 390, height: 780 });
  ok(await page.isVisible('#catToggle') && await page.isHidden('#cats'), 'phone: categories collapsed behind a button');
  await page.click('#catToggle');
  const boxes = await page.$$eval('#cats .cat', (bs) => bs.map((b) => b.getBoundingClientRect()).map((r) => ({ x: r.x, y: r.y })));
  ok(boxes.length > 1 && boxes.every((b, i) => !i || (b.x === boxes[0].x && b.y > boxes[i - 1].y)) && await page.isHidden('#rows'), 'phone: categories open as a vertical list over the guide');
  const pick = await page.$eval('#cats .cat:nth-child(2)', (b) => b.dataset.cat);
  await page.click('#cats .cat:nth-child(2)');
  ok(await page.isHidden('#cats') && await page.isVisible('#rows') && (await page.textContent('#catCur')) === pick, 'phone: picking a category closes the list and shows it');
  if (process.env.SHOT_DIR) await page.screenshot({ path: path.join(process.env.SHOT_DIR, 'guide-phone.png') });
  await page.setViewportSize({ width: 1280, height: 800 });
  ok(await page.isHidden('#catToggle') && await page.isVisible('#cats'), 'desktop: categories rail is always shown');
  await page.fill('#gq', 'test');
  await page.waitForSelector('.grow .chan', { timeout: 30000 });

  await page.click('.grow .chan');
  await page.waitForFunction(() => { const v = document.querySelector('#video'); return v && v.readyState >= 2; }, null, { timeout: 45000 }).catch(() => {});
  const playing = await page.evaluate(() => document.querySelector('#video').readyState);
  ok(playing >= 2, `live channel plays in the web app (readyState ${playing})`);
  await page.click('#stClose');

  // A stream that fails to start (the server answers 502 on the playlist more often than hls.js retries)
  // must not leave the player spinning: it shows the server's reason, rebuilds itself and then plays.
  let refused = 0;
  await page.route('**/live/**/index.m3u8*', (route) => {
    if (refused++ < 4) return route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'Stream failed to start', detail: 'provider busy' }) });
    return route.continue();
  });
  await page.click('.grow .chan');
  const said = await page.waitForFunction(() => /provider busy.*Retrying/.test(document.querySelector('#stStatus').textContent), null, { timeout: 30000 }).then(() => true).catch(() => false);
  ok(said, 'a stream that fails to start explains why and retries');
  await page.waitForFunction(() => document.querySelector('#video').readyState >= 2, null, { timeout: 60000 }).catch(() => {});
  ok(await page.evaluate(() => document.querySelector('#video').readyState) >= 2 && refused > 4, `the player recovers once the server answers (${refused} playlist requests)`);
  await page.unroute('**/live/**/index.m3u8*');
  await page.click('#stClose');

  // ---- catch-up: go back in the guide, replay an ended programme, open the channel's archive, record from it ----
  ok(await page.inputValue('#gDay') === 'now', 'the day picker starts on today');
  const catchupReqs = [];
  page.on('request', (r) => { if (r.url().includes('/catchup/')) catchupReqs.push(r.url()); });
  await page.click('#gPrev'); await page.waitForTimeout(300); await page.click('#gPrev');
  await page.waitForSelector('.prog.arch', { timeout: 30000 });
  ok(await page.locator('.prog.arch').count() >= 2, 'ended programmes on a catch-up channel are marked in the guide');
  if (process.env.SHOT_DIR) await page.screenshot({ path: path.join(process.env.SHOT_DIR, 'catchup-guide.png') });
  await page.locator('.prog.arch').first().click();
  await page.waitForSelector('#menu:not([hidden])');
  if (process.env.SHOT_DIR) await page.screenshot({ path: path.join(process.env.SHOT_DIR, 'catchup-menu.png') });
  ok(await page.isVisible('#menu button:has-text("watch (catch-up)")') && await page.isVisible('#menu button:has-text("record from the catch-up archive")'), 'catch-up actions offered for an ended programme');
  ok(!(await page.isVisible('#menu button:has-text("record every day")')), 'no live-recording options for a programme that has ended');
  await page.click('#menu button:has-text("watch (catch-up)")');
  await page.waitForFunction(() => document.querySelector('#video').readyState >= 2, null, { timeout: 60000 }).catch(() => {});
  ok(await page.evaluate(() => document.querySelector('#video').readyState) >= 2, 'an ended programme plays from the archive in the web app');
  ok(catchupReqs.some((u) => /\/catchup\/1\/\d+\/\d+\/index\.m3u8\?t=/.test(u)) && catchupReqs.some((u) => /seg_\d+\.ts\?t=/.test(u)), 'catch-up playlist and segments carry the session token');
  ok(/catch-up/.test(await page.textContent('#stNext')), 'the player says it is playing from catch-up');
  if (process.env.SHOT_DIR) await page.screenshot({ path: path.join(process.env.SHOT_DIR, 'catchup-player.png') });
  await page.click('#stActions button:has-text("catch-up list")');
  await page.waitForSelector('#sheet:not([hidden]) .ep.cu', { timeout: 30000 });
  ok(/catch-up · Test Pattern HD/.test(await page.textContent('#shTitle')) && /Archived 2/.test(await page.textContent('#shBody')) && /on now/.test(await page.textContent('#shBody')), 'the channel catch-up list shows archived programmes and the one on now');
  ok(await page.isVisible('#shBody .cu-range input[type=datetime-local]'), 'any time range can be picked');
  await page.locator('#shBody .ep.cu', { hasText: 'Archived 2' }).locator('button:has-text("record")').click();
  await page.waitForFunction(() => /from the catch-up archive/.test(document.querySelector('#toast').textContent), null, { timeout: 10000 }).catch(() => {});
  const st = await (await fetch(`http://127.0.0.1:${port}/api/record/status`)).json();
  const arc = [...st.active, ...st.recent].find((r) => r.title === 'Archived 2');
  ok(arc && arc.archive && arc.archive.end - arc.archive.start === 33 * 60000, 'record from the archive: the programme plus the usual padding (1 min before, 2 after)');
  if (process.env.SHOT_DIR) await page.locator('#sheet .sh-in').screenshot({ path: path.join(process.env.SHOT_DIR, 'catchup-sheet.png') });
  await page.click('#shClose');
  await page.click('#stClose');
  if (arc && arc.status !== 'done') await fetch(`http://127.0.0.1:${port}/api/record/${arc.id}/stop`, { method: 'POST' });

  await page.click('#pivot [data-view="settings"]');
  await page.waitForSelector('#remotePanel:not([hidden])');
  ok(await page.isVisible('#account') && /dave@example\.com/.test(await page.textContent('#acWho')), 'settings shows the signed-in account');
  await page.waitForFunction(() => /online/.test(document.querySelector('#rmStatus').textContent));
  ok((await page.textContent('#rmStatus')).includes(pub), 'remote access panel shows the tunnel address');
  ok(/dave@example\.com/.test(await page.textContent('#rmMembers')), 'paired accounts listed');
  ok(await page.isVisible('#updatePanel'), 'updates panel shown');
  const ver = require('../package.json').version;
  const webLine = await page.waitForFunction((v) => document.querySelector('#about').textContent.includes('Web app: ' + v), ver, { timeout: 10000 }).then(() => true).catch(() => false);
  ok(webLine, `about shows the web app version (${ver})`);
  await page.click('#browseDl');
  await page.waitForSelector('#picker:not([hidden])');
  await page.waitForFunction(() => document.querySelectorAll('#pkList button').length > 0);
  await page.fill('#pkPath', path.join(tmp, 'media')); await page.click('#pkGo');
  await page.waitForFunction(() => [...document.querySelectorAll('#pkList button')].some((b) => /Movies/.test(b.textContent)));
  await page.click('#pkList button:has-text("Movies")');
  await page.waitForFunction(() => /Movies$/.test(document.querySelector('#pkPath').value) && !document.querySelector('#pkUse').disabled);
  await page.click('#pkUse');
  ok((await page.inputValue('#sDlDir')) === path.join(tmp, 'media', 'Movies'), 'folder picker browses the server and fills the field');

  if (process.env.SHOT_DIR) {
    await page.locator('#remotePanel').screenshot({ path: path.join(process.env.SHOT_DIR, 'remote-panel.png') });
    await page.locator('#updatePanel').screenshot({ path: path.join(process.env.SHOT_DIR, 'update-panel.png') });
  }

  // ---- movies & tv shows home (Netflix-style rows) and parental controls, through the tunnel ----
  const local = (u, body, method = 'PUT') => fetch(`http://127.0.0.1:${port}${u}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  await page.click('#pivot [data-view="movies"]');
  await page.click('#mvLists [data-list="home"]');
  await page.waitForSelector('#mvHome .hero', { timeout: 30000 });
  ok((await page.textContent('#mvHome .hero h2')) === 'Big Blockbuster' && await page.locator('#mvHome .hrow').count() >= 3, 'movies home: featured title and rows');
  ok(await page.locator('#mvHome .hrow[aria-label="Top 10 movies this week"] .rank').first().textContent() === '1', 'movies home: top 10 row ranked');
  if (process.env.SHOT_DIR) await page.screenshot({ path: path.join(process.env.SHOT_DIR, 'movies-home.png') });
  await page.click('#mvHome .hrow .card');
  await page.waitForSelector('#sheet:not([hidden])');
  await page.waitForFunction(() => /very big film/.test(document.querySelector('#shPlot').textContent));
  ok(true, 'a poster opens the movie info panel');
  await page.waitForSelector('#shActions button:has-text("mark watched")');
  await page.click('#shActions button:has-text("mark watched")');
  await page.waitForSelector('#shActions button:has-text("watch again")');
  ok(await page.isVisible('#shActions button:has-text("✓ watched")') && await page.isVisible('#shActions button:has-text("⬇ download")'), 'movie panel: watched mark and download, like an episode');
  await page.click('#shActions button:has-text("✓ watched")');
  await page.waitForSelector('#shActions button:has-text("watch now")');
  await page.click('#shClose');

  // ---- movies has the tv shows page's tabs: discover and my movies ----
  const tabs = (sel) => page.$$eval(sel + ' button', (bs) => bs.map((b) => b.textContent.replace(/\(.*/, '').trim()));
  ok((await tabs('#mvLists')).join() === 'Home,Browse all,Discover,My movies' && (await tabs('#tvLists')).join() === 'Home,Browse all,Discover,My shows', 'movies and tv shows have the same tabs');
  await page.click('#mvLists [data-list="discover"]');
  await page.waitForSelector('#mdGrid .card', { timeout: 30000 });
  ok(/Big Blockbuster/.test(await page.textContent('#mdGrid')) && !/Not On Provider/.test(await page.textContent('#mdGrid')), 'movies discover: only what the provider has');
  if (process.env.SHOT_DIR) await page.screenshot({ path: path.join(process.env.SHOT_DIR, 'movies-discover.png') });
  await page.click('#mdGrid .card:has-text("Big Blockbuster")');
  await page.waitForFunction(() => /Popularity/.test(document.querySelector('#shFacts').textContent) && /very big film/.test(document.querySelector('#shPlot').textContent));
  ok(await page.isVisible('#shActions button:has-text("watch now")'), 'movies discover: a card opens the full movie panel');
  await page.click('#shClose');
  await page.click('#mdFilters [data-f="theaters"]');
  await page.waitForSelector('#mdGrid .card:has-text("Not On Provider")', { timeout: 30000 });
  ok(/not on your provider yet/.test(await page.textContent('#mdGrid .card:has-text("Not On Provider")')), 'in theaters also lists movies the provider lacks, marked');
  await page.click('#mdGrid .card:has-text("Not On Provider")');
  await page.waitForSelector('#shActions button:has-text("monitor")');
  await page.click('#shActions button:has-text("monitor")');
  await page.waitForSelector('#shActions button.on', { timeout: 30000 });
  await page.click('#shClose');
  await page.click('#mvLists [data-list="mine"]');
  await page.waitForSelector('#movies .show-row:has-text("Not On Provider")', { timeout: 30000 });
  ok(/\(1\)/.test(await page.textContent('#wCount')) && /not on your provider yet/.test(await page.textContent('#movies')), 'my movies lists the monitored movie and its state');
  if (process.env.SHOT_DIR) await page.screenshot({ path: path.join(process.env.SHOT_DIR, 'my-movies.png') });
  await page.setViewportSize({ width: 390, height: 780 });
  ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'phone: my movies fits the width');
  if (process.env.SHOT_DIR) { await page.screenshot({ path: path.join(process.env.SHOT_DIR, 'my-movies-phone.png') }); await page.click('#mvLists [data-list="discover"]'); await page.waitForSelector('#mdGrid .card'); await page.screenshot({ path: path.join(process.env.SHOT_DIR, 'movies-discover-phone.png') }); await page.click('#mvLists [data-list="mine"]'); await page.waitForSelector('#movies .show-row'); }
  await page.setViewportSize({ width: 1280, height: 800 });
  page.once('dialog', (d) => d.accept());
  await page.click('#movies .show-row button:has-text("remove")');
  await page.waitForSelector('#movies .empty', { timeout: 30000 });
  ok(true, 'my movies: a monitored movie can be removed');

  await page.click('#pivot [data-view="shows"]');
  await page.click('#tvLists [data-list="home"]');
  await page.waitForSelector('#tvHome .hrow .card', { timeout: 30000 });
  ok((await page.textContent('#tvHome')).includes('Space Show'), 'tv shows home lists the provider’s popular show');
  if (process.env.SHOT_DIR) await page.screenshot({ path: path.join(process.env.SHOT_DIR, 'shows-home.png') });

  // ---- a show: newest season first, with air dates ----
  await page.click('#tvHome .hrow .card');
  await page.waitForFunction(() => /2022/.test(document.querySelector('#shBody').textContent), null, { timeout: 30000 });
  const seasons = await page.locator('#shBody .season .st').allTextContents();
  ok(seasons.length === 2 && /^Season 2 .*aired Feb 8, 2022$/.test(seasons[0]) && /^Season 1 .*aired Jan 5, 2021 – Jan 12, 2021$/.test(seasons[1]), `seasons newest first with their air dates (${seasons.join(' | ')})`);
  ok(/^aired Jan 5, 2021/.test(await page.locator('#shBody .ep', { hasText: 'Pilot' }).locator('small').textContent()), 'episodes show the date they aired');
  ok(/S1E1/.test(await page.textContent('#shActions')), 'play still starts from the first episode');
  if (process.env.SHOT_DIR) await page.screenshot({ path: path.join(process.env.SHOT_DIR, 'show-seasons.png') });
  await page.setViewportSize({ width: 360, height: 780 });
  if (process.env.SHOT_DIR) await page.screenshot({ path: path.join(process.env.SHOT_DIR, 'show-seasons-phone.png') });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.click('#shClose');

  // ---- tv shows "Browse all" on a phone: search by name, readable dropdowns, header tabs ----
  await page.setViewportSize({ width: 360, height: 780 });
  await page.click('#tvLists [data-list="library"]');
  await page.fill('#showsQ', 'SPACE.show');
  await page.waitForFunction(() => /Space Show/.test(document.querySelector('#showsGrid').textContent), null, { timeout: 30000 });
  ok(true, 'tv shows search finds a show by name (case and punctuation ignored)');
  const phone = await page.evaluate(() => {
    const w = (sel) => document.querySelector(sel).getBoundingClientRect().width;
    const r = (sel) => document.querySelector(sel).getBoundingClientRect();
    return { cat: w('#showsCat'), sort: w('#showsSort'), sameRow: Math.abs(r('#showsCat').top - r('#showsSort').top) < 2,
      word: getComputedStyle(document.querySelector('#top .brand .word')).display,
      mask: getComputedStyle(document.querySelector('#pivot')).maskImage || getComputedStyle(document.querySelector('#pivot')).webkitMaskImage };
  });
  ok(phone.cat >= 150 && phone.sort >= 150 && phone.sameRow, `phone: category and sort dropdowns side by side and wide enough for their labels (${Math.round(phone.cat)}px, ${Math.round(phone.sort)}px)`);
  ok(phone.word === 'none' && /gradient/.test(phone.mask || ''), 'phone: header shows the logo mark and fades the sideways-scrolling tabs');
  if (process.env.SHOT_DIR) await page.screenshot({ path: path.join(process.env.SHOT_DIR, 'shows-browse-phone.png') });
  await page.fill('#showsQ', '');
  await page.setViewportSize({ width: 1280, height: 800 });

  // ---- a search that finds nothing says why ----
  await page.click('#pivot [data-view="movies"]');
  await page.click('#mvLists [data-list="library"]');
  await page.fill('#moviesQ', 'space show');
  await page.click('#moviesGrid button:has-text("search tv shows")', { timeout: 30000 });
  await page.waitForFunction(() => /Space Show/.test(document.querySelector('#showsGrid').textContent), null, { timeout: 30000 });
  ok(await page.isVisible('#view-shows'), 'movie search points to a match on the tv shows page');
  await local('/api/vod/categories/hidden', { kind: 'movies', hidden: ['Action'] });
  await page.click('#pivot [data-view="movies"]');
  await page.fill('#moviesQ', 'blockbuster');
  await page.waitForSelector('#moviesGrid button:has-text("show it")', { timeout: 30000 });
  if (process.env.SHOT_DIR) await page.screenshot({ path: path.join(process.env.SHOT_DIR, 'search-filtered.png') });
  await page.click('#moviesGrid button:has-text("show it")');
  await page.waitForSelector('#moviesGrid .card:has-text("Big Blockbuster")', { timeout: 30000 });
  ok(true, 'movie search offers a match hidden by the filters');

  // kids: suggested from the rating, switchable, and saved in its own folder
  {
    const shot = async (name) => { if (process.env.SHOT_DIR) await page.locator('#sheet .sh-in').screenshot({ path: path.join(process.env.SHOT_DIR, name + '.png') }); };
    const picked = (t) => page.waitForSelector(`#shKids button[aria-pressed="true"]:text-is("${t}")`, { timeout: 30000 });
    const sees = (re) => page.waitForFunction((s) => new RegExp(s).test(document.querySelector('#shKids small')?.textContent), re, { timeout: 30000 });
    await page.click('#moviesGrid .card:has-text("Big Blockbuster")');
    await sees('Rated PG-13, for teens'); await picked('Movies');
    await page.click('#shKids button:text-is("Kids Movies")');
    await picked('Kids Movies'); await shot('kids-movie');
    await page.click('#shActions button:has-text("download")');
    const kidFile = path.join(tmp, 'media', 'Kids Movies', 'Big Blockbuster (2003).mp4');
    for (let i = 0; i < 60 && !fs.existsSync(kidFile); i++) await page.waitForTimeout(250);
    ok(fs.existsSync(kidFile), 'movie sheet: age rating shown, choosing Kids Movies saves it there');

    // a bad copy: replace it by another one from the provider, then take the movie out of continue watching
    {
      mock.vod.push({ stream_id: 950, name: '4K: Big Blockbuster (2003)', category_id: '11', container_extension: 'mkv', tmdb: '603' });
      const src = { source: { type: 'xtream', server: `http://127.0.0.1:${xport}`, username: 'u', password: 'p' } };
      const refreshLib = () => local('/api/settings', { ...src, shrinkGB: 5, vodRegion: 'all' }).then(() => local('/api/settings', { vodRegion: 'us' }));
      await refreshLib();
      await local('/api/progress/m-100', { pos: 600, dur: 6000 });
      await page.evaluate(() => openMovieSheet({ id: '100', name: 'Big Blockbuster', ext: 'mp4' }, []));
      await page.click('#shActions button:has-text("replace copy")');
      await page.waitForFunction(() => /4K \(3840×1600\) · 18\.4 Mbps/.test(document.querySelector('.copies')?.textContent), null, { timeout: 30000 });
      ok(/the copy you have now/.test(await page.textContent('.copies .ep >> nth=0')) && /keep the original quality/.test(await page.textContent('.copies')), 'replace copy: lists the copies with their quality');
      await shot('replace-copy');
      await page.setViewportSize({ width: 390, height: 780 }); await page.locator('.copies').scrollIntoViewIfNeeded(); await shot('replace-copy-phone');
      ok(await page.evaluate(() => document.querySelector('#sheet .sh-in').scrollWidth <= document.querySelector('#sheet .sh-in').clientWidth), 'replace copy fits a phone');
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.click('.copies .ep:has-text("4K:") button');
      const newFile = kidFile.replace(/mp4$/, 'mkv');
      for (let i = 0; i < 60 && (!fs.existsSync(newFile) || fs.existsSync(kidFile)); i++) await page.waitForTimeout(250);
      ok(fs.existsSync(newFile) && !fs.existsSync(kidFile), 'the picked copy replaces the old file, in the same folder');
      await page.click('#shClose');

      await page.click('#pivot [data-view="downloads"]');
      await page.click('#dlFiles .item:has-text("Big Blockbuster") button:text-is("replace")');
      await page.waitForSelector('.copies .ep button', { timeout: 30000 });
      ok(true, 'downloads: a movie file opens the same choice');
      const deleted = page.waitForEvent('dialog').then(async (d) => { const t = d.message(); await d.accept(); return t; });
      await page.click('#shActions button:has-text("delete download")');
      ok(/Big Blockbuster \(2003\)\.mkv/.test(await deleted), 'delete download asks first and names the file');
      for (let i = 0; i < 40 && fs.existsSync(newFile); i++) await page.waitForTimeout(100);
      ok(!fs.existsSync(newFile), 'the download is deleted');
      await page.waitForSelector('#shActions button:has-text("⬇ download")', { timeout: 30000 });
      await page.click('#shClose');

      await local('/api/vod/categories/hidden', { kind: 'movies', hidden: [] });
      await local('/api/progress/m-102', { pos: 300, dur: 6000 });
      await page.click('#pivot [data-view="movies"]');
      await page.click('#mvLists [data-list="home"]');
      await page.evaluate(() => loadHome('movies', true));
      ok(!(await page.textContent('#mvHome')).includes(': Big'), 'a 4K copy is titled like the movie');
      const conts = page.locator('.hrow[aria-label="Continue watching"] .contcard');
      await conts.nth(1).waitFor({ timeout: 30000 });
      if (process.env.SHOT_DIR) { await conts.first().scrollIntoViewIfNeeded(); await page.screenshot({ path: path.join(process.env.SHOT_DIR, 'continue-remove.png') }); }
      await conts.filter({ hasText: 'Unknown Gem' }).locator('button[aria-label^="Info"]').click();
      await page.waitForSelector('#sheet:not([hidden]) #shActions button:has-text("remove from continue watching")', { timeout: 30000 });
      await page.click('#shClose');
      await conts.filter({ hasText: 'Unknown Gem' }).locator('button[aria-label^="Remove"]').click();
      await page.waitForFunction(() => document.querySelectorAll('.contcard').length === 1);
      ok(await page.evaluate(() => /^Remove/.test(document.activeElement.getAttribute('aria-label'))), 'continue watching: ✕ removes one movie and the focus moves to the next');
      await page.locator('.contcard button[aria-label^="Remove"]').click();
      await page.waitForFunction(() => !document.querySelector('.hrow[aria-label="Continue watching"]'));
      await page.evaluate(() => loadHome('movies', true));
      await page.waitForSelector('#mvHome .hero', { timeout: 30000 });
      ok(!(await conts.count()), 'continue watching: removing the last one removes the row, and it stays gone');
      mock.vod.splice(mock.vod.findIndex((x) => x.stream_id === 950), 1);
      await refreshLib();
      await local('/api/settings', { shrinkGB: 0 });
      await page.click('#mvLists [data-list="library"]');
    }

    await page.evaluate(() => openShowSheet({ id: '7', name: 'Space Show', year: 2021 }));
    await sees('Rated TV-PG'); await picked('TV Shows'); await shot('kids-show');
    await page.click('#shKids button:text-is("Kids TV Shows")');
    await page.click('#shActions button:has-text("monitor")');
    await page.selectOption('.monpanel select[aria-label="Monitor"]', 'future');
    await page.click('.monpanel button:has-text("start monitoring")');
    await page.waitForSelector('#shActions .mon.on', { timeout: 30000 });
    ok((await (await fetch(`http://127.0.0.1:${port}/api/shows`)).json()).items[0].kids === true, 'show sheet: monitoring saves the kids choice');
    await page.click('#shKids button:text-is("TV Shows")');
    await page.waitForFunction(() => /will be saved in TV Shows/.test(document.querySelector('#toast').textContent), null, { timeout: 30000 });
    ok((await (await fetch(`http://127.0.0.1:${port}/api/shows`)).json()).items[0].kids === false, 'show sheet: switching a monitored show applies at once');
    // file size: for new episodes of the show, and for the ones already here
    {
      const showNow = async () => (await fetch(`http://127.0.0.1:${port}/api/shows/7`)).json();
      await page.selectOption('#shSize select', 'medium');
      await page.waitForFunction(() => /Saved for new episodes/.test(document.querySelector('#toast').textContent), null, { timeout: 30000 });
      ok((await showNow()).show.size === 'medium', 'show sheet: the file size of a monitored show is saved at once');
      await fetch(`http://127.0.0.1:${port}/api/shows/7`, { method: 'DELETE' });

      const dir = path.join(tmp, 'media', 'TV Shows', 'Space Show', 'Season 01'), big = path.join(dir, 'Space Show - S01E01 - Pilot.mkv');
      fs.mkdirSync(dir, { recursive: true });
      const made = require('child_process').spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=25:duration=6', '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '8M', '-minrate', '8M', '-maxrate', '8M', '-bufsize', '2M', '-x264-params', 'nal-hrd=cbr', '-y', big]);
      const old = made.status === 0 ? fs.statSync(big).size : 0;
      fs.renameSync(big, big.replace(/mkv$/, 'mp4'));                      // the provider calls this episode an mp4
      const file = big.replace(/mkv$/, 'mp4');
      await page.click('#shClose');
      await page.evaluate(() => openShowSheet({ id: '7', name: 'Space Show', year: 2021 }));
      await page.click('#shSize button:has-text("make downloaded episodes smaller")', { timeout: 30000 });
      await page.waitForFunction(() => /1 file: 6 MB → about 2 MB/.test(document.querySelector('.shrinkpanel')?.textContent), null, { timeout: 30000 });
      await shot('show-size');
      await page.setViewportSize({ width: 390, height: 780 }); await page.locator('.shrinkpanel').scrollIntoViewIfNeeded(); await shot('show-size-phone');
      ok(await page.evaluate(() => document.querySelector('#sheet .sh-in').scrollWidth <= document.querySelector('#sheet .sh-in').clientWidth), 'show sheet: says what shrinking saves, and fits a phone');
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.selectOption('.shrinkpanel select[aria-label="Make them"]', 'small');
      await page.waitForSelector('.shrinkpanel button:text-is("start"):not([disabled])', { timeout: 30000 });
      const asked = page.waitForEvent('dialog').then(async (d) => { const t = d.message(); await d.accept(); return t; });
      await page.click('.shrinkpanel button:text-is("start")');
      ok(/cannot be undone/.test(await asked), 'shrinking asks first');
      for (let i = 0; i < 120 && fs.statSync(file).size === old; i++) await page.waitForTimeout(250);
      ok(fs.statSync(file).size < old / 4, `the downloaded episode went from ${old} to ${fs.statSync(file).size} bytes`);
      await page.click('#shClose');

      await page.click('#pivot [data-view="downloads"]');
      await page.click('#dlShrink button:has-text("make files smaller")', { timeout: 30000 });
      await page.waitForFunction(() => /already that small|could not be read/.test(document.querySelector('.shrinkpanel')?.textContent), null, { timeout: 30000 });
      const scopes = await page.$$eval('.shrinkpanel select[aria-label="Which files"] option', (o) => o.map((x) => x.textContent));
      ok(scopes[0] === 'All TV shows' && scopes.includes('Everything downloaded') && scopes.includes('Space Show'), 'downloads: shrink all shows, everything or one show: ' + scopes);
      if (process.env.SHOT_DIR) await page.screenshot({ path: path.join(process.env.SHOT_DIR, 'downloads-size.png') });
      await page.click('.shrinkpanel button:text-is("cancel")');
      await page.waitForSelector('#dlShrink button:has-text("make files smaller")');
      await page.click('#dlFiles .item:has-text("S01E01") button:text-is("shrink")');
      await page.waitForFunction(() => /Nothing here to make smaller|→ about/.test(document.querySelector('.shrinkpanel')?.textContent), null, { timeout: 30000 });
      ok(/S01E01 - Pilot\.mp4/.test(await page.textContent('.shrinkpanel')), 'downloads: one file can be shrunk');
      await page.click('.shrinkpanel button:text-is("cancel")');

      await page.click('#pivot [data-view="settings"]');
      await page.waitForFunction(() => document.querySelector('#sDlDir').value, null, { timeout: 30000 });
      await page.selectOption('#sTvSize', 'high');
      if (process.env.SHOT_DIR) { await page.locator('#sTvSizeBox').scrollIntoViewIfNeeded(); await page.screenshot({ path: path.join(process.env.SHOT_DIR, 'settings-size.png') }); }
      await page.evaluate(() => saveSettings());
      ok((await (await fetch(`http://127.0.0.1:${port}/api/settings`)).json()).tvSize === 'high', 'settings: episode file size is saved');
      await local('/api/settings', { tvSize: '' });
      fs.rmSync(path.dirname(dir), { recursive: true, force: true });
      await page.click('#pivot [data-view="movies"]');
      await page.click('#mvLists [data-list="library"]');
    }

    await page.evaluate(() => openRelease({ id: 603, title: 'Big Blockbuster', overview: 'x' }));
    await picked('Movies');
    await page.click('#shKids button:text-is("Kids Movies")');
    await page.setViewportSize({ width: 390, height: 780 }); await shot('kids-release-phone'); await page.setViewportSize({ width: 1280, height: 800 });
    await page.click('#shClose');
    ok(true, 'release sheet: kids choice offered');
  }
  await local('/api/vod/categories/hidden', { kind: 'movies', hidden: [] });
  await page.fill('#moviesQ', '');
  await page.waitForSelector('#moviesGrid .card:has-text("Big Blockbuster")', { timeout: 30000 });
  ok(await page.evaluate(async () => { const c = document.querySelector('#moviesGrid .card'); c.focus(); await loadLib('movies', false, true); return c.isConnected && document.activeElement === c; }), 'browse all: refreshing in place keeps the posters and the focus');
  // hiding every category asks first; an empty home says why and brings them back
  await page.click('#moviesCats');
  await page.click('#moviesCatPanel button:text-is("hide all")');
  ok(/hides every category/.test(await page.textContent('#moviesCatPanel p')) && (await (await fetch(`http://127.0.0.1:${port}/api/vod/categories?kind=movies`)).json()).length > 0, 'hide all: asks again before hiding every category');
  await page.click('#moviesCatPanel button:text-is("hide all")');
  await page.waitForFunction(() => /^0 of/.test(document.querySelector('#moviesCatPanel p').textContent));
  await page.waitForFunction(() => /hidden\)/.test(document.querySelector('#moviesCat').textContent));
  await page.evaluate(() => resetVodViews());
  await page.click('#mvLists [data-list="home"]');
  await page.waitForSelector('#mvHome button:has-text("show all movie categories")', { timeout: 30000 });
  if (process.env.SHOT_DIR) await page.screenshot({ path: path.join(process.env.SHOT_DIR, 'home-hidden.png') });
  await page.click('#mvHome button:has-text("choose categories")');
  await page.waitForSelector('#moviesCatPanel:not([hidden]) .catlist label');
  ok(true, 'home: an empty page opens the category list');
  await page.click('#mvLists [data-list="home"]');
  await page.click('#mvHome button:has-text("show all movie categories")');
  await page.waitForSelector('#mvHome .hrow .card:has-text("Big Blockbuster")', { timeout: 30000 });
  ok(true, 'home: showing the categories again fills the page');
  await page.click('#mvLists [data-list="home"]');

  // release lists: smaller US studios and foreign movies are left out, one tap shows them
  await local('/api/settings', { tmdbKey: 'tmdbkey', tmdbBase: `http://127.0.0.1:${xport}/tmdb/3` });
  await page.click('#mvLists [data-list="discover"]');
  await page.click('#mdFilters [data-f="soon"]');
  await page.waitForSelector('#mdGrid .card:has-text("Future Film")', { timeout: 30000 });
  ok(/2 smaller or foreign hidden/.test(await page.textContent('#mdNote')) && await page.locator('#mdGrid .card').count() === 1, 'coming to theaters: smaller and foreign movies left out');
  if (process.env.SHOT_DIR) await page.screenshot({ path: path.join(process.env.SHOT_DIR, 'releases-filtered.png') });
  await page.click('#mdNote .relall');
  await page.waitForSelector('#mdGrid .card:has-text("Corp Sword")', { timeout: 30000 });
  ok(await page.locator('#mdGrid .card').count() === 3, 'coming to theaters: show all brings them back');
  await page.click('#mdNote .relall');
  await page.waitForSelector('#mdGrid .card:has-text("Corp Sword")', { state: 'detached', timeout: 30000 });
  await local('/api/settings', { tmdbKey: 'testkey', tmdbBase: `http://127.0.0.1:${xport}/tmdb` });
  await page.click('#mdFilters [data-f="all"]');
  await page.click('#mvLists [data-list="home"]');

  ok((await local('/api/parental', { enabled: true, newPin: '2468', level: 'little' })).enabled, 'parental controls turned on (little kids)');
  await page.reload();
  await page.waitForSelector('#cloud', { state: 'hidden', timeout: 30000 });
  await page.click('#pivot [data-view="movies"]');
  await page.waitForSelector('#mvHome .kidsbar', { timeout: 30000 });
  ok(await page.isVisible('#plock.on') && !(await page.locator('#mvHome .hero').count()) && !(await page.textContent('#mvHome')).includes('Big Blockbuster'), 'locked device: PG-13 movie hidden, lock shown');
  if (process.env.SHOT_DIR) await page.screenshot({ path: path.join(process.env.SHOT_DIR, 'movies-locked.png') });
  await page.click('#plock');
  await page.waitForSelector('#pinDlg:not([hidden])');
  await page.fill('#pinIn', '1111'); await page.click('#pinForm button.solid');
  await page.waitForFunction(() => /Wrong PIN/.test(document.querySelector('#pinErr').textContent));
  ok(true, 'wrong PIN refused');
  await page.fill('#pinIn', '2468'); await page.click('#pinForm button.solid');
  await page.waitForSelector('#mvHome .hero', { timeout: 30000 });
  ok(await page.isHidden('#pinDlg') && !(await page.locator('#plock.on').count()), 'the PIN unlocks this device (header goes through the tunnel)');
  const vodReq = page.waitForResponse((r) => r.url().includes('/vodplay/m-100/direct'), { timeout: 30000 });
  await page.click('#mvHome .hero button.solid');
  const vr = await vodReq;
  ok(/[?&]pu=/.test(vr.url()) && [200, 206].includes(vr.status()), `unlocked video link carries the unlock (HTTP ${vr.status()})`);
  await page.click('#stClose');
  await page.click('#plock');
  await page.waitForSelector('#mvHome .kidsbar', { timeout: 30000 });
  ok(await page.isVisible('#plock.on'), 'locking again restores parental controls on this device');
  await local('/api/parental', { pin: '2468', enabled: false });

  // a reload reuses the saved session (no pairing again)
  await page.reload();
  await page.waitForSelector('#cloud', { state: 'hidden', timeout: 30000 });
  await page.waitForFunction(() => document.querySelector('#rows .empty, #rows .grow'), null, { timeout: 30000 });
  ok(true, 'reload reconnects to the last server without pairing again');

  await page.click('#pivot [data-view="settings"]');
  await page.click('#account .clSignOut');
  await page.waitForSelector('#clSignin:not([hidden])');
  ok(true, 'sign out returns to the sign-in screen');

  // ---- TV mode: the Android TV app (WebView with window.PulseTVNative) ----
  {
    const ctx = await browser.newContext({ viewport: { width: 960, height: 540 } });
    const tv = await ctx.newPage();
    tv.on('console', (m) => { if (m.type() === 'error') errors.push('[tv] ' + m.text()); });
    tv.on('pageerror', (e) => errors.push('[tv] ' + e.message));
    tv.on('dialog', (d) => d.accept());
    await tv.addInitScript((b) => {
      window.PULSE_FIRESTORE_BASE = b;
      window.__playing = [];
      window.PulseTVNative = { deviceName: () => 'Living Room TV', appVersion: () => '1.0.0', setPlaying: (p) => window.__playing.push(p) };
    }, fb.base);
    const tvTok = fb.deviceToken('tv1');
    await tv.route('https://www.gstatic.com/firebasejs/**', (route) => {
      const body = route.request().url().endsWith('firebase-auth.js') ? FAKE_AUTH(tok, { uid: 'tv1', token: tvTok }) : FAKE_APP;
      route.fulfill({ status: 200, contentType: 'text/javascript', headers: { 'Access-Control-Allow-Origin': '*' }, body });
    });
    await tv.route(`${pub}/**`, (route) => route.continue({ headers: { ...route.request().headers(), 'x-forwarded-for': '198.51.100.9' } }));
    const tvPair = await (await fetch(`http://127.0.0.1:${port}/api/remote/pairing`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"role":"viewer"}' })).json();

    await tv.goto(siteUrl + '/');
    await tv.waitForSelector('#clSignin:not([hidden])');
    ok(await tv.evaluate(() => document.documentElement.classList.contains('tv')), 'TV app: the web app switches to TV mode');
    ok(await tv.isHidden('#clGoogle') && await tv.isVisible('#clDevice'), 'TV app: Google sign-in (blocked in WebViews) replaced by a pairing code');
    const focused = await tv.waitForFunction(() => document.activeElement && document.activeElement.id === 'clDevice', null, { timeout: 5000 }).then(() => true).catch(() => false);
    ok(focused, 'TV app: the remote has focus on the sign-in screen without a pointer');
    await tv.keyboard.press('Enter');
    await tv.waitForSelector('#clPair:not([hidden])');
    await tv.keyboard.type(tvPair.code);
    await tv.keyboard.press('Enter');
    await tv.waitForSelector('#cloud', { state: 'hidden', timeout: 30000 });
    const m = app.remote.members().find((x) => x.uid === 'tv1');
    ok(m && m.name === 'Living Room TV' && m.role === 'viewer', `TV app: paired with only a code, listed by the TV's name (${m ? m.name + ', ' + m.role : 'missing'})`);

    // D-pad: from the search box down into the guide, left to the channel name, Enter plays.
    await tv.focus('#gq');
    await tv.keyboard.type('test');
    await tv.waitForFunction(() => /Test Pattern HD/.test(document.querySelector('#rows').textContent), null, { timeout: 30000 });
    let at = '';
    for (let i = 0; i < 8 && !/chan|prog/.test(at); i++) { await tv.keyboard.press('ArrowDown'); at = await tv.evaluate(() => document.activeElement.className); }
    for (let i = 0; i < 6 && !/\bchan\b/.test(at); i++) { await tv.keyboard.press('ArrowLeft'); at = await tv.evaluate(() => document.activeElement.className); }
    ok(/\bchan\b/.test(at), `TV app: arrow keys move focus into the guide to a channel (${at})`);
    await tv.keyboard.press('Enter');
    await tv.waitForSelector('#stage:not([hidden])');
    const played = await tv.waitForFunction(() => window.__playing.includes(true), null, { timeout: 45000 }).then(() => true).catch(() => false);
    ok(played, 'TV app: the channel plays and the app is told (screen stays on, updates wait)');
    ok(await tv.evaluate(() => TvMode.back()) === true && await tv.isHidden('#stage'), 'TV app: Back closes the player');
    await tv.waitForFunction(() => window.__playing[window.__playing.length - 1] === false, null, { timeout: 10000 }).catch(() => {});
    ok(await tv.evaluate(() => window.__playing[window.__playing.length - 1]) === false, 'TV app: the app is told playback stopped');
    await tv.click('#pivot [data-view="settings"]');
    ok(await tv.evaluate(() => TvMode.back()) === true && await tv.evaluate(() => document.querySelector('#pivot [data-view="guide"]').classList.contains('on')), 'TV app: Back from another page returns to the guide');
    ok(await tv.evaluate(() => TvMode.back()) === false, 'TV app: Back on the guide lets the app exit');

    await tv.click('#pivot [data-view="settings"]');
    const aboutTv = await tv.waitForFunction(() => /Android TV app: 1\.0\.0/.test(document.querySelector('#about').textContent), null, { timeout: 10000 }).then(() => true).catch(() => false);
    ok(aboutTv, 'TV app: settings → about shows the TV app version');
    ok(/this TV \(Living Room TV\), with a pairing code/.test(await tv.textContent('#acWho')), 'TV app: account panel says the TV is paired with a code');

    // Movies home (Netflix-style rows): from the featured title down into a row of posters, along it, open one, Back.
    await tv.click('#pivot [data-view="movies"]');
    await tv.click('#mvLists [data-list="home"]');
    await tv.waitForSelector('#mvHome .hrow .card', { timeout: 30000 });
    await tv.focus('#mvHome .hero .solid');
    let inRow = false;
    for (let i = 0; i < 4 && !inRow; i++) { await tv.keyboard.press('ArrowDown'); inRow = await tv.evaluate(() => !!document.activeElement.closest('#mvHome .strip')); }
    ok(inRow, 'TV app: D-pad goes down from the featured title into a row of posters');
    const lastInRow = await tv.evaluate(() => { const st = document.activeElement.closest('.strip'); st.lastElementChild.focus(); return st.lastElementChild.title; });
    await tv.keyboard.press('ArrowRight');
    ok(await tv.evaluate(() => document.activeElement.title) === lastInRow, 'TV app: Right at the end of a row of posters stays there');
    await tv.evaluate(() => document.querySelector('#pivot [data-view="guide"]').focus());
    await tv.keyboard.press('ArrowRight');
    ok(await tv.evaluate(() => document.activeElement.dataset.view) === 'movies', 'TV app: Right moves along a line (top menu: guide → movies)');
    await tv.evaluate(() => [...document.querySelectorAll('#mvHome .strip .card')].find((c) => c.title === 'Big Blockbuster').focus());
    await tv.keyboard.press('Enter');
    await tv.waitForSelector('#sheet:not([hidden]), #pinDlg:not([hidden])', { timeout: 15000 });
    ok(await tv.evaluate(() => TvMode.back()) === true && await tv.isHidden('#sheet') && await tv.isHidden('#pinDlg'), 'TV app: OK opens a poster, Back closes it');
    await tv.click('#pivot [data-view="guide"]');

    // A web release while the TV is idle: the page reloads itself onto the new version.
    const vfile = path.join(WEB, 'version.json');
    const vOld = fs.readFileSync(vfile, 'utf8');
    await tv.evaluate(() => TvMode.checkWeb());   // remembers the version it runs
    fs.writeFileSync(vfile, JSON.stringify({ ...JSON.parse(vOld), version: '9.9.9', commit: 'f00dbab' }));
    try {
      const reloaded = tv.waitForEvent('load', { timeout: 15000 }).then(() => true).catch(() => false);
      await tv.evaluate(() => TvMode.checkWeb()).catch(() => {});   // the page reloads under it
      ok(await reloaded, 'TV app: a new web release reloads the idle app');
      const said = await tv.waitForFunction(() => /PrimeTV updated to 9\.9\.9/.test(document.querySelector('#toast').textContent), null, { timeout: 15000 }).then(() => true).catch(() => false);
      ok(said, 'TV app: it says it was updated');
      await tv.waitForSelector('#cloud', { state: 'hidden', timeout: 30000 });
      ok(true, 'TV app: after the reload it reconnects to the server by itself');
    } finally { fs.writeFileSync(vfile, vOld); }
    await ctx.close();
  }

  // ---- local mode: the server's own page (what the Windows app window shows) ----
  const lp = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  lp.on('console', (m) => { if (m.type() === 'error') errors.push('[local] ' + m.text()); });
  lp.on('pageerror', (e) => errors.push('[local] ' + e.message));
  await lp.goto(`http://127.0.0.1:${port}/`);
  await lp.waitForFunction(() => document.querySelector('#rows .empty, #rows .grow'), null, { timeout: 30000 });
  ok(await lp.evaluate(() => !Remote.cloud && Remote.role === 'admin') && await lp.isHidden('#cloud') && await lp.isHidden('#login'), 'local page opens without sign-in on the PC');
  await lp.click('#pivot [data-view="settings"]');
  await lp.waitForSelector('#remotePanel:not([hidden])');
  ok(await lp.isHidden('#account') && await lp.isVisible('#setForm'), 'local page: settings and remote access, no cloud account panel');
  await lp.click('#rmPair');
  await lp.waitForSelector('#rmCode:not([hidden])');
  ok(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test((await lp.textContent('#rmCode b')).trim()), 'pairing code made from the PC');
  await lp.close();

  const real = errors.filter((e) => !/Failed to load resource|ERR_ABORTED/.test(e));
  ok(!real.length, 'no console errors' + (real.length ? ': ' + real.join(' | ') : ''));

  await browser.close(); await app.shutdown(); mock.close(); fb.close(); site.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(process.exitCode ? 'FAILED' : 'ALL PASSED');
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error(e); process.exit(1); });
