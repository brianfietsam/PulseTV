'use strict';
require('./env');   // PRIMETV_* settings (PULSETV_* and LUXXETV_* still accepted)
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Readable } = require('stream');
const { Config } = require('./config');
const { Sources } = require('./sources');
const { Recorder } = require('./recorder');
const { Live } = require('./live');
const { Scheduler } = require('./scheduler');
const { Epg } = require('./epg');
const { Downloads, SIZES, cleanSize } = require('./downloads');
const { findFfmpeg, listEncoders } = require('./ffmpeg');
const { Tmdb } = require('./tmdb');
const { TvDiscover, MovieDiscover } = require('./discover');
const { Vod, findMatch } = require('./vod');
const { Curator, isAdultName, REGIONS, MAINSTREAM } = require('./curate');
const { RELEASE_FILTERS, releaseAllowed } = require('./releasefilter');
const { audienceOf } = require('./audience');
const { Browse } = require('./browse');
const { Watchlist } = require('./watchlist');
const { Shows, MONITOR, NEW_SEASONS } = require('./shows');
const { Progress } = require('./progress');
const { buildInfo } = require('./version');
const { Tunnel, PROVIDERS, cleanUrl } = require('./tunnel');
const { Remote, ROLES } = require('./remote');
const { Updater } = require('./updater');
const { listDirs } = require('./fsbrowse');

const PUBLIC = path.join(__dirname, '..', 'public');
const HLS_JS = path.join(require.resolve('hls.js/package.json'), '..', 'dist', 'hls.min.js');

function isPrivateIp(ip) {
  ip = (ip || '').replace(/^::ffff:/, '');
  return ip === '::1' || /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|f[cd][0-9a-f]{2}:|fe80:)/i.test(ip);
}
const forwarded = (req) => !!(req.headers['x-forwarded-for'] || req.headers['cf-connecting-ip'] || req.headers['forwarded'] || req.headers['x-real-ip']);
const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => res.status(e.status && e.status >= 400 && e.status < 600 ? e.status : 500).json({ error: e.message }));
const SEGMENT = /^seg_\d+\.ts$/;
// Media players cannot send headers, so a remote session token rides along as ?t= on every segment.
const tokenizePlaylist = (text, token) => (token ? String(text).replace(/^(seg_\d+\.ts)[ \t\r]*$/gm, `$1?t=${encodeURIComponent(token)}`) : String(text));

// shell: optional host integration, e.g. the Windows app passes { kind: 'electron', check, install } for auto-updates.
async function start({ dataDir, port, shell }) {
  const cfg = new Config(dataDir);
  const sources = new Sources(cfg, dataDir);
  let ffmpeg = findFfmpeg(cfg.get().ffmpegPath);
  const getFfmpeg = () => ffmpeg;
  const epg = new Epg({ cfg, sources, dataDir });
  const recorder = new Recorder({ cfg, sources, getFfmpeg });
  const live = new Live({ cfg, sources, getFfmpeg, dataDir });
  const scheduler = new Scheduler({ cfg, dataDir, recorder, sources });
  const tmdb = new Tmdb({ cfg, dataDir });
  const vod = new Vod({ cfg, sources, tmdb, dataDir });
  const discover = new TvDiscover({ tmdb, vod, dataDir });
  const downloads = new Downloads({ cfg, vod, dataDir, getFfmpeg });
  const watchlist = new Watchlist({ cfg, dataDir, tmdb, vod, sources });
  const releaseFilter = () => (RELEASE_FILTERS.includes(cfg.get().releaseFilter) ? cfg.get().releaseFilter : 'studios');
  // Is a movie big enough for the release lists? One on the watchlist was picked by hand: it always shows.
  const releaseShown = async (id) => {
    const mode = releaseFilter();
    return mode === 'all' || !!watchlist.get(id) || releaseAllowed(await tmdb.releaseDates(id).catch(() => null), mode, curator.region());
  };
  const movieDiscover = new MovieDiscover({ tmdb, vod, watchlist, dataDir, releaseShown });
  const shows = new Shows({ cfg, dataDir, vod, downloads });
  const progress = new Progress(dataDir);
  const curator = new Curator({ cfg, meta: vod.meta });
  vod.curator = curator;
  const browse = new Browse({ tmdb, vod, progress });
  downloads.onFinished = (job) => shows.downloaded(job);
  watchlist.onDone = (file) => downloads.queueShrink(file);
  watchlist.onRemove = (file) => downloads.forget(file);
  downloads.onReplaced = (from, to, job) => {
    watchlist.replaced(from, to, job && { streamId: job.source.id, name: job.title, ext: job.source.ext });
    if (job) progress.move('m-' + job.from, 'm-' + job.source.id);
  };
  downloads.onShrunk = (from, to) => { watchlist.relocate(from, to); shows.relocate(from, to); };
  const desktopToken = crypto.randomBytes(16).toString('hex');

  // 'luxxetv-ok' predates the PrimeTV rename: changing it would sign every browser out.
  const authToken = () => crypto.createHmac('sha256', cfg.get().sessionSecret).update('luxxetv-ok:' + (cfg.get().webUsername || '') + '|' + cfg.get().webPassword).digest('hex');
  const cookieOf = (req) => Object.fromEntries((req.headers.cookie || '').split(/;\s*/).filter(Boolean).map((c) => { const i = c.indexOf('='); return [c.slice(0, i), c.slice(i + 1)]; }));
  const setAuthCookie = (res) => res.setHeader('Set-Cookie', `ltv=${authToken()}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 86400}`);
  const passwordOk = (req) => {
    const t = cookieOf(req).ltv || '';
    const a = Buffer.from(t), b = Buffer.from(authToken());
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };

  // ---- remote access: tunnel + cloud link + auto-update ----
  const instanceId = crypto.randomBytes(12).toString('hex');   // lets the tunnel health check recognise this very process
  let server = null;
  let remote = null;
  const tunnel = new Tunnel({ cfg, dataDir, instanceId, getPort: () => server.address().port, defaultProvider: () => (remote && remote.website() ? 'cloudflare' : 'none') });
  const busyReason = () => {
    if (recorder.status().active.length) return 'a recording is running';
    const soon = Date.now() + 15 * 60000, pad = (cfg.get().padBeforeMin || 0) * 60000;
    if (scheduler.list().some((it) => it.start - pad <= soon && it.end > Date.now())) return 'a scheduled recording starts soon';
    if (live.sessions.size || live.vod.size) return 'someone is watching';
    if (downloads.shrinking) return 'a download is being shrunk';
    return '';
  };
  let updater = null;
  remote = new Remote({ cfg, dataDir, tunnel, defaultWebsite: () => buildInfo().website, info: () => ({ ...buildInfo(), update: updater && updater.status() }), isBusyInfo: () => ({ recording: recorder.status().active.length }) });
  updater = new Updater({ cfg, current: buildInfo().version, website: () => remote.website(), shell, busy: busyReason });

  const publicHost = (req) => {
    const h = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
    if (/\.(trycloudflare\.com|ts\.net)$/.test(h)) return true;
    const u = tunnel.url();
    try { return !!u && new URL(u).hostname === h; } catch { return false; }
  };
  const isRemote = (req) => !isPrivateIp(req.socket.remoteAddress) || forwarded(req) || publicHost(req);
  const bearer = (req) => {
    const h = String(req.headers.authorization || '');
    if (h.startsWith('Bearer ')) return h.slice(7).trim();
    return typeof req.query.t === 'string' ? req.query.t : '';
  };
  // Who is asking: the PC itself / LAN (no password), a password-cookie browser, or a paired web-app user.
  const principal = (req) => {
    if (req._who !== undefined) return req._who;
    let who = null;
    const tok = bearer(req);
    if (tok) who = remote.verify(tok);
    if (!who && cfg.get().webPassword && passwordOk(req)) who = { kind: 'password', role: 'admin' };
    if (!who && !cfg.get().webPassword && !isRemote(req)) who = { kind: 'local', role: 'admin' };
    req._who = who;
    return who;
  };
  const authed = (req) => !!principal(req);
  const isAdmin = (req) => (principal(req) || {}).role === 'admin';
  const admin = (req, res, next) => (isAdmin(req) ? next() : res.status(403).json({ error: 'Only an admin of this server can do that' }));

  // Browsers allowed to call this server cross-origin: the PrimeTV web app (and its preview channels).
  const allowedOrigin = (origin) => {
    if (!origin) return false;
    const extra = [...(cfg.get().remote && cfg.get().remote.allowedOrigins || []), ...String(process.env.PRIMETV_ALLOWED_ORIGINS || '').split(',')].map((o) => o.trim().replace(/\/+$/, '')).filter(Boolean);
    if (extra.includes(origin)) return true;
    // The website this server is linked to, and the one its build belongs to: a release built for a new
    // custom domain must reach servers whose settings still name the old address.
    for (const site of [remote.website(), remote.defaultWebsite()]) {
      try { if (site && new URL(site).origin === origin) return true; } catch { /* bad setting */ }
    }
    const pid = remote.status().projectId;
    if (pid) {
      const esc = pid.replace(/[^a-z0-9-]/gi, '');
      if (new RegExp(`^https://${esc}(--[a-z0-9-]+)?\\.(web\\.app|firebaseapp\\.com)$`, 'i').test(origin)) return true;
    }
    return false;
  };

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '256kb' }));

  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (allowedOrigin(origin)) {
      res.set({
        'Access-Control-Allow-Origin': origin, Vary: 'Origin',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, Range, X-Pulse-Unlock, X-Luxxe-Unlock',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
        'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
        'Access-Control-Max-Age': '600',
      });
      if (req.headers['access-control-request-private-network']) res.set('Access-Control-Allow-Private-Network', 'true');
    }
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
  });

  // Endpoints the web app uses to sign in; they check their own credentials.
  const OPEN = new Set(['/api/remote/ping', '/api/remote/challenge', '/api/remote/session', '/api/remote/pair', '/api/auth']);

  // Without a password the server is LAN-only, except for paired web-app users with a session token.
  app.use((req, res, next) => {
    if (!cfg.get().webPassword && isRemote(req) && !OPEN.has(req.path) && !principal(req)) {
      return res.status(403).send('PrimeTV: open it from the PrimeTV web app, or set a web password in Settings to allow access from outside your home network.');
    }
    next();
  });

  // Desktop shell hands over a one-time-per-run token so it never needs the password.
  app.use((req, res, next) => {
    if (req.query.desktop && req.query.desktop === desktopToken) { setAuthCookie(res); return res.redirect('/'); }
    next();
  });

  const failures = new Map();
  app.post('/api/login', wrap(async (req, res) => {
    const ip = req.socket.remoteAddress;
    const f = failures.get(ip) || { n: 0, until: 0 };
    if (Date.now() < f.until) return res.status(429).json({ error: 'Too many attempts, wait a moment' });
    const { webPassword: pw, webUsername: user = '' } = cfg.get();
    const same = (a, b) => { const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || '')); return x.length === y.length && crypto.timingSafeEqual(x, y); };
    const userOk = !user || same(String(req.body.username || '').trim().toLowerCase(), user.toLowerCase());
    if (pw && same(req.body.password, pw) && userOk) {
      failures.delete(ip); setAuthCookie(res); return res.json({ ok: true });
    }
    f.n++; if (f.n >= 5) f.until = Date.now() + Math.min(60000, 2000 * f.n); failures.set(ip, f);
    res.status(401).json({ error: cfg.get().webUsername ? 'Wrong username or password' : 'Wrong password' });
  }));
  app.get('/api/auth', (req, res) => {
    const who = principal(req);
    res.json({ ok: !!who, passwordSet: !!cfg.get().webPassword, usernameSet: !!cfg.get().webUsername, kind: who ? who.kind : null, role: who ? who.role : null });
  });

  // ---- web app sign-in (see server/remote.js) ----
  app.get('/api/remote/ping', (req, res) => { res.set('Cache-Control', 'no-store'); res.json({ ok: true, instance: instanceId, serverId: remote.serverId() }); });
  app.post('/api/remote/challenge', wrap(async (req, res) => res.json(remote.challenge())));
  // Rate limits are per client; behind a tunnel the client is in the proxy headers.
  const clientKey = (req) => [req.socket.remoteAddress, req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()].join('|');
  app.post('/api/remote/session', wrap(async (req, res) => res.json(await remote.session(req.body || {}, clientKey(req)))));
  app.post('/api/remote/pair', wrap(async (req, res) => res.json(await remote.pair(req.body || {}, clientKey(req)))));

  app.use(express.static(PUBLIC));
  app.get('/vendor/hls.min.js', (req, res) => res.sendFile(HLS_JS));

  const guard = (req, res, next) => (authed(req) ? next() : res.status(401).json({ error: 'auth' }));
  app.use(['/api', '/live', '/rec', '/dl', '/vodplay', '/catchup'], guard);
  app.use('/api/fs', admin);

  // ---- parental controls (server/curate.js): every device is restricted until it is unlocked with the PIN ----
  const locked = (req) => curator.locked(req);
  const KIDS_MSG = 'Parental controls are on. Unlock with the PIN to do that.';
  const noKids = (req, res, next) => (locked(req) ? res.status(403).json({ error: KIDS_MSG, parental: true }) : next());
  const blocked = (res) => res.status(403).json({ error: 'Parental controls block this title. Unlock with the PIN to watch it.', parental: true });
  app.get('/api/parental', (req, res) => res.json(curator.parentalPublic(req)));
  app.post('/api/parental/unlock', wrap(async (req, res) => {
    try { res.json(curator.unlock((req.body || {}).pin)); } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
  }));
  app.put('/api/parental', admin, wrap(async (req, res) => {
    try { curator.update(req.body || {}); browse.invalidate(); res.json(curator.parentalPublic(req)); }
    catch (e) { res.status(e.status || 400).json({ error: e.message }); }
  }));
  // Forgotten PIN: only at the server PC itself (its own window or a browser on it). Not from other devices on the
  // home network: without a web password those are admins too, and a child's tablet must not be able to clear the PIN.
  const onThisPc = (req) => /^(127\.|::1$|::ffff:127\.)/.test(req.socket.remoteAddress || '') && !isRemote(req);
  app.post('/api/parental/reset', admin, (req, res) => {
    if (!onThisPc(req)) return res.status(403).json({ error: 'For safety the PIN can only be reset on the server PC itself (open PrimeTV there).' });
    curator.reset(); res.json(curator.parentalPublic(req));
  });

  // ---- channels ----
  app.get('/api/categories', wrap(async (req, res) => {
    const d = await sources.ensure();
    const hidden = new Set(cfg.get().hiddenCategories || []);
    const counts = new Map();
    d.channels.forEach((c) => counts.set(c.cat, (counts.get(c.cat) || 0) + 1));
    const kids = locked(req);
    const all = d.categories.filter((c) => !(kids && isAdultName(c.name))).map((c) => ({ ...c, count: counts.get(c.name) || 0, hidden: hidden.has(c.name) }));
    res.json(req.query.all ? all : all.filter((c) => !c.hidden));
  }));
  app.put('/api/categories/hidden', wrap(async (req, res) => {
    const list = Array.isArray(req.body.hidden) ? req.body.hidden.map(String) : [];
    cfg.update({ hiddenCategories: list });
    res.json({ ok: true });
  }));
  app.get('/api/channels', wrap(async (req, res) => {
    res.json(await sources.query({ cat: req.query.cat, q: req.query.q, offset: +req.query.offset || 0, limit: Math.min(+req.query.limit || 200, 500), block: locked(req) ? isAdultName : null }));
  }));
  app.get('/api/epg/:id', wrap(async (req, res) => {
    // Prefer the downloaded XMLTV guide (hours ahead); fall back to the provider's short EPG.
    const ch = await sources.getChannel(req.params.id);
    const now = Date.now();
    const list = ch && epg.status().ready ? epg.get(ch.epgId, now - 3600000, now + 12 * 3600000) : [];
    if (list.length) return res.json(list.map((p) => ({ title: p.t, desc: p.d, start: p.s, end: p.e })));
    res.json(await sources.epg(req.params.id));
  }));

  // ---- favorites (stored on the PC so every device shares them) ----
  app.get('/api/favorites', (req, res) => res.json(cfg.get().favorites || []));
  app.put('/api/favorites/:id', wrap(async (req, res) => {
    const id = String(req.params.id);
    const set = new Set(cfg.get().favorites || []);
    if (req.body.on) set.add(id); else set.delete(id);
    cfg.update({ favorites: [...set] });
    res.json({ ok: true, count: set.size });
  }));
  app.post('/api/refresh', wrap(async (req, res) => {
    sources.invalidate(); epg.invalidate(); vod.invalidate();
    const d = await sources.ensure(true);
    epg.ensureStarted(true);
    res.json({ channels: d.channels.length, categories: d.categories.length });
  }));

  // ---- TV guide ----
  app.get('/api/guide', wrap(async (req, res) => {
    const st = epg.ensureStarted();
    if (!st.ready) return res.json({ loading: !!st.loading, error: st.error });
    const d = await sources.ensure();
    const from = +req.query.from || Date.now();
    const to = from + (Math.min(+req.query.hours || 6, 24)) * 3600000;
    const only = req.query.cat !== '__fav__' && req.query.only !== '0';   // favorites always list every channel
    const items = (await sources.query({ cat: req.query.cat, q: req.query.q, offset: 0, limit: 1e9, block: locked(req) ? isAdultName : null })).items;
    const rows = [];
    for (const it of items) {
      const progs = epg.get(d.byId.get(it.id).epgId, from, to);
      if (only && !progs.length) continue;
      rows.push({ id: it.id, name: it.name, logo: it.logo, archive: it.archive || 0, progs });
    }
    const offset = +req.query.offset || 0, limit = Math.min(+req.query.limit || 40, 100);
    res.json({ from, to, total: rows.length, rows: rows.slice(offset, offset + limit), updated: st.updated, refreshing: st.loading });
  }));
  app.get('/api/guide/status', (req, res) => res.json(epg.status()));
  app.post('/api/guide/refresh', (req, res) => { epg.invalidate(); res.json(epg.ensureStarted(true)); });

  // ---- catch-up: past programmes the provider keeps (Xtream tv_archive) ----
  // Every past programme inside the channel's archive window, newest first. The provider's own list says
  // which ones it really has; the downloaded guide fills in the rest of the window.
  app.get('/api/catchup/:id', wrap(async (req, res) => {
    const ch = await sources.getChannel(req.params.id);
    if (!ch) return res.status(404).json({ error: 'Unknown channel' });
    const w = sources.archiveWindow(ch);
    if (!w) return res.json({ id: ch.id, name: ch.name, archive: 0, items: [] });
    const byStart = new Map();
    if (epg.status().ready) for (const p of epg.get(ch.epgId, w.from, w.to)) byStart.set(p.s, { title: p.t, desc: p.d, start: p.s, end: p.e, archived: null });
    let listing = [], listingError = null;
    try { listing = await sources.archiveListing(ch.id); } catch (e) { listingError = e.message; }
    for (const p of listing) {
      if (p.end <= w.from || p.start >= w.to) continue;
      const known = byStart.get(p.start);
      byStart.set(p.start, { title: p.title || (known && known.title) || '', desc: p.desc || (known && known.desc) || '', start: p.start, end: p.end, archived: p.archived });
    }
    const items = [...byStart.values()].filter((p) => p.start >= w.from - 60000 && p.start < w.to)
      .map((p) => ({ ...p, airing: p.end > w.to })).sort((a, b) => b.start - a.start);
    res.json({ id: ch.id, name: ch.name, archive: ch.archive, from: w.from, items, listingError });
  }));

  // Watch a stretch of the archive: converted to HLS like a movie, so it can be paused and sought.
  // The start and end are in the path so the playlist's relative segment links keep them.
  const catchupKey = (r) => `c-${r.ch.id}-${r.start}-${r.end}`;
  app.get('/catchup/:id/:start/:end/index.m3u8', wrap(async (req, res) => {
    const r = await sources.archiveRange(req.params.id, +req.params.start, +req.params.end);
    if (r.start !== +req.params.start) return res.status(400).json({ error: 'Catch-up start must be a whole minute' });
    const s = await live.ensureVod(catchupKey({ ...r, end: +req.params.end }), sources.archiveUrl(r.ch, r.start, r.end));
    s.last = Date.now();
    let f = await live.waitPlaylist(s, 45000);
    if (f && live.vodEmpty(s)) f = null;
    if (!f) {
      let detail = s.err.trim().split('\n').pop() || (s.proc.exitCode === null ? 'no picture from the provider within 45 seconds' : 'the provider sent no video');
      live.stopVod(s);
      // The usual cause: every connection the account allows is in use (another device is watching).
      try {
        const u = ((await sources.accountInfo()) || {}).user_info || {};
        if (+u.max_connections && +u.active_cons >= +u.max_connections) detail = `your provider account is using ${u.active_cons} of ${u.max_connections} connections. Stop watching on another device and try again`;
      } catch { /* keep the ffmpeg reason */ }
      return res.status(502).json({ error: "The provider's archive did not start", detail });
    }
    res.set({ 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
    res.send(tokenizePlaylist(fs.readFileSync(f, 'utf8'), typeof req.query.t === 'string' ? req.query.t : ''));
  }));
  app.get('/catchup/:id/:start/:end/:file', (req, res) => {
    if (!SEGMENT.test(req.params.file)) return res.status(404).end();
    const s = live.vod.get(`c-${req.params.id}-${req.params.start}-${req.params.end}`);
    if (!s) return res.status(404).end();
    s.last = Date.now();
    res.set('Cache-Control', 'no-store');
    res.sendFile(path.join(s.dir, req.params.file), (err) => { if (err && !res.headersSent) res.status(404).end(); });
  });

  // ---- recording ----
  // { channelId, minutes, title } records live TV; with archive: { start, end } (ms) it records from catch-up.
  app.post('/api/record', wrap(async (req, res) => {
    const b = req.body || {};
    let archive = b.archive && typeof b.archive === 'object' ? { start: +b.archive.start, end: +b.archive.end } : null;
    if (archive && b.pad !== false) {
      // Like scheduled recordings: start a little early and end a little late (games run over), within the archive.
      const c = cfg.get(), w = sources.archiveWindow(await sources.getChannel(b.channelId));
      const start = archive.start - (c.padBeforeMin || 0) * 60000;
      archive = { start: w && archive.start >= w.from ? Math.max(start, w.from) : start, end: archive.end + (c.padAfterMin || 0) * 60000 };
    }
    res.json(await recorder.start({ channelId: b.channelId, minutes: +b.minutes || 0, title: String(b.title || '').slice(0, 200), archive }));
  }));
  app.get('/api/record/status', (req, res) => res.json(recorder.status()));
  app.post('/api/record/:id/stop', (req, res) => res.json({ ok: recorder.stop(req.params.id) }));

  app.get('/api/recordings', (req, res) => res.json(recorder.list()));
  app.delete('/api/recordings/:name', (req, res) => {
    const f = recorder.resolve(req.params.name);
    if (!f) return res.status(404).json({ error: 'not found' });
    if (recorder.list().find((r) => r.name === req.params.name)?.recording) return res.status(409).json({ error: 'Still recording' });
    fs.unlinkSync(f);
    res.json({ ok: true });
  });
  app.get('/rec/:name', (req, res) => {
    const f = recorder.resolve(req.params.name);
    if (!f) return res.status(404).end();
    if (req.query.download) return res.download(f);
    res.sendFile(f); // supports HTTP Range -> seeking
  });

  // ---- movies & TV shows (Xtream VOD) ----
  const kindOf = (req) => (req.query.kind === 'series' ? 'series' : 'movies');
  app.get('/api/vod/categories', wrap(async (req, res) => res.json(await vod.categories(kindOf(req), !!req.query.all, locked(req)))));
  // The Netflix-style home: featured title + rows (continue watching, top 10, popular, new, genres...).
  app.get('/api/vod/browse', wrap(async (req, res) => res.json({ ...await browse.home(kindOf(req), { locked: locked(req) }), parental: curator.parentalPublic(req) })));
  app.put('/api/vod/categories/hidden', admin, (req, res) => res.json({ hidden: vod.setHidden(req.body.kind === 'series' ? 'series' : 'movies', req.body.hidden) }));
  app.get('/api/vod/discover', wrap(async (req, res) => {
    if (!tmdb.configured()) return res.json({ needsKey: true, items: [] });
    res.json(await (kindOf(req) === 'movies' && req.query.kind ? movieDiscover : discover).list({ filter: req.query.filter, sort: req.query.sort, locked: locked(req), unfiltered: req.query.unfiltered === '1' }));
  }));
  app.get('/api/vod/items', wrap(async (req, res) => {
    res.json(await vod.query({ kind: kindOf(req), cat: req.query.cat, q: req.query.q, sort: req.query.sort,
      offset: +req.query.offset || 0, limit: Math.min(+req.query.limit || 60, 200), locked: locked(req), unfiltered: req.query.unfiltered === '1' }));
  }));
  // Opening or playing one title: only parental controls can block it.
  const seriesOk = async (req, id) => {
    if (!locked(req)) return true;
    const it = (await vod.ensure('series')).byId.get(String(id));
    return !!it && curator.playable('series', it, true);
  };
  app.get('/api/vod/movie/:id', wrap(async (req, res) => {
    if (locked(req) && !await curator.playable('movies', await vod.movie(req.params.id), true)) return blocked(res);
    res.json({ ...await vod.movieInfo(req.params.id), download: movieState(await vod.movie(req.params.id)) });
  }));
  // ---- a downloaded movie that turned out bad: delete it, or replace it by this or another copy on the provider ----
  const watchFile = (m) => (watchlist.forMovie(m) || {}).file;
  const movieState = (m) => downloads.movieState(m, watchFile(m));
  const movieFiles = (m) => downloads.movieFiles(m, watchFile(m));
  const movieIds = () => new Map([...watchlist.items.filter((i) => i.status === 'done' && i.file && i.vod).map((i) => [path.resolve(watchlist.dirOf(i), i.file), String(i.vod.streamId)]), ...downloads.movieIds()]);
  app.get('/api/vod/movie/:id/copies', noKids, wrap(async (req, res) => {
    const list = await vod.copies(req.params.id), ids = movieIds(), files = movieFiles(list[0]);
    const current = files.map((f) => ids.get(f)).find(Boolean) || '';
    res.json({ copies: list.map((c) => ({ id: c.id, name: c.name, cat: c.cat, ext: c.ext, lowQuality: c.lowQuality, current: c.id === current })), files: files.map((f) => path.basename(f)), shrinkGB: +cfg.get().shrinkGB || 0 });
  }));
  app.get('/api/vod/movie/:id/quality', noKids, wrap(async (req, res) => res.json(await vod.quality((await vod.movie(req.params.id)).id))));
  app.post('/api/vod/movie/:id/replace', noKids, wrap(async (req, res) => {
    const b = req.body || {}, list = await vod.copies(req.params.id);
    const copy = list.find((c) => c.id === String(b.copy));
    if (!copy) return res.status(400).json({ error: 'That copy is no longer on your provider' });
    const files = movieFiles(list[0]);
    if (!files.length) return res.status(404).json({ error: 'This movie is not downloaded' });
    res.json(downloads.replaceMovie(list[0], copy, { files, full: !!b.full }));
  }));
  app.delete('/api/vod/movie/:id/download', noKids, wrap(async (req, res) => {
    const files = movieFiles(await vod.movie(req.params.id));
    await downloads.removeMovie(files);
    res.json({ ok: files.length > 0, deleted: files.length });
  }));
  app.get('/api/vod/series/:id', wrap(async (req, res) => {
    if (!await seriesOk(req, req.params.id)) return blocked(res);
    res.json(await vod.series(req.params.id));
  }));
  // Air dates the provider left out, looked up on TMDB. Asked for separately so the episode list never waits for it.
  app.get('/api/vod/series/:id/airdates', wrap(async (req, res) => {
    if (!await seriesOk(req, req.params.id)) return blocked(res);
    res.json(await vod.airDates(req.params.id));
  }));

  // ---- downloads ----
  // Who a title is for, to suggest "kids" before downloading or monitoring it.
  const audience = async (kind, id) => {
    const it = (await vod.ensure(kind)).byId.get(String(id));
    if (!it) throw new Error(kind === 'series' ? 'Unknown show' : 'Unknown movie');
    if (curator.isAdult(it)) return audienceOf({ kind, adult: true });   // never looked up: it may share a kids film's name
    return vod.meta.audience(kind, it);
  };
  app.get('/api/vod/audience', noKids, wrap(async (req, res) => res.json(await audience(kindOf(req), req.query.id))));
  // Kids folder or not: what the user chose, else what the show is monitored as, else the suggestion.
  const wantKids = async (kind, id, chosen) => {
    if (typeof chosen === 'boolean') return chosen;
    const s = kind === 'series' && shows.get(id);
    if (s) return !!s.kids;
    let t;
    const slow = new Promise((r) => { t = setTimeout(r, 8000, { kids: false }); });   // TMDB is slow: do not hold up the download
    try { return (await Promise.race([audience(kind, id), slow])).kids; } catch { return false; } finally { clearTimeout(t); }
  };
  const showSize = (id) => (shows.get(id) || {}).size || '';   // the file size picked for a monitored show
  app.post('/api/downloads', noKids, wrap(async (req, res) => {
    const b = req.body || {};
    const kids = await wantKids(b.type === 'movie' ? 'movies' : 'series', b.type === 'movie' ? b.id : b.seriesId, b.kids);
    const size = b.size !== undefined ? cleanSize(b.size) : showSize(b.seriesId);
    let jobs;
    if (b.type === 'movie') jobs = await downloads.addMovie(b.id, { kids });
    else if (b.type === 'season') jobs = await downloads.addEpisodes(b.seriesId, { season: b.season, kids, size });
    else if (b.type === 'series') jobs = await downloads.addEpisodes(b.seriesId, { kids, size });
    else if (b.type === 'episode') jobs = await downloads.addEpisodes(b.seriesId, { episodeId: b.episodeId, kids, size });
    else return res.status(400).json({ error: 'Unknown download type' });
    res.json({ queued: jobs.length, jobs, kids });
  }));
  app.get('/api/downloads', (req, res) => res.json({
    jobs: downloads.list(), files: downloads.files(movieIds()), partials: downloads.partials(watchlist.partFiles()), free: downloads.freeSpace(), freeTv: downloads.freeSpaceTv(),
    watch: watchlist.list().filter((w) => ['queued', 'downloading', 'failed'].includes(w.status)),   // shown in the same queue
    sizes: downloads.sizes(),
  }));
  // Make files you already have smaller. With a size (high, medium, small): one file { f }, folders { under: [...] }
  // or a show { show, season }; dry: true only says what it would save. Without one: { f } to the size in Settings.
  app.post('/api/downloads/shrink', noKids, wrap(async (req, res) => {
    const b = req.body || {};
    if (b.size) {
      let files;
      if (b.show) files = shows.files(await vod.series(String(b.show)), b.season ?? null);
      else if (Array.isArray(b.under)) {
        const under = b.under.map((u) => String(u).replace(/\/+$/, ''));
        files = downloads.files().filter((f) => under.some((u) => !u || f.rel.startsWith(u + '/'))).map((f) => downloads.resolve(f.rel));
      } else files = [downloads.resolve(b.f)].filter((f) => f && !f.endsWith('.part'));
      files = files.filter(Boolean);
      if (!files.length) return res.status(404).json({ error: 'Nothing downloaded here' });
      return res.json(await downloads.shrinkFiles(files, b.size, { dry: !!b.dry }));
    }
    const f = downloads.resolve(b.f);
    if (!f || f.endsWith('.part')) return res.status(404).json({ error: 'not found' });
    const job = downloads.queueShrink(f, downloads.targetBytes() || 5e9);
    if (!job) return res.status(400).json({ error: 'This file is already small enough' });
    res.json(job);
  }));
  app.post('/api/downloads/shrink/stop', noKids, (req, res) => res.json({ stopped: downloads.stopShrinking() }));
  app.post('/api/downloads/partial/resume', wrap(async (req, res) => res.json(await downloads.resumePartial(req.body.f, showSize))));
  app.delete('/api/downloads/partial', (req, res) => {
    const part = downloads.partials(watchlist.partFiles()).find((p) => p.rel === req.query.f);   // never one still in use
    res.json({ ok: !!part && downloads.remove(part.rel) });
  });
  app.post('/api/downloads/:id/retry', (req, res) => res.json({ ok: downloads.retry(req.params.id) }));
  app.post('/api/downloads/clear', (req, res) => { downloads.clearFinished(); res.json({ ok: true }); });
  app.post('/api/downloads/:id/cancel', (req, res) => res.json({ ok: downloads.cancel(req.params.id) }));
  app.delete('/api/downloads/file', (req, res) => res.json({ ok: downloads.remove(req.query.f) }));
  app.get('/dl', noKids, (req, res) => {
    const f = downloads.resolve(req.query.f);
    if (!f) return res.status(404).end();
    if (req.query.download) return res.download(f);
    res.sendFile(f);
  });

  // ---- monitored TV shows (Sonarr-style) ----
  app.get('/api/shows', (req, res) => res.json({ items: shows.list(), status: shows.status(), options: shows.options() }));
  app.post('/api/shows/check', wrap(async (req, res) => res.json(await shows.check(req.body && req.body.id))));
  app.get('/api/shows/:id', wrap(async (req, res) => {
    if (!await seriesOk(req, req.params.id)) return blocked(res);
    const show = await vod.series(req.params.id);
    const s = shows.get(req.params.id);
    res.json({ show: s ? shows.pub(s, show) : null, episodes: shows.episodes(show), options: shows.options(), sizes: downloads.sizes() });
  }));
  const showOpts = async (id, b = {}) => ({ monitor: b.monitor, newSeasons: b.newSeasons, specials: b.specials, size: b.size, search: b.search, kids: await wantKids('series', id, b.kids) });
  app.post('/api/shows', noKids, wrap(async (req, res) => res.json(await shows.add(req.body.id, await showOpts(req.body.id, req.body)))));
  app.put('/api/shows/:id', noKids, wrap(async (req, res) => {
    if (!shows.get(req.params.id)) return res.status(404).json({ error: 'This show is not monitored' });
    res.json(await shows.add(req.params.id, await showOpts(req.params.id, req.body)));
  }));
  app.delete('/api/shows/:id', noKids, (req, res) => res.json({ ok: shows.remove(req.params.id) }));
  app.put('/api/shows/:id/kids', noKids, wrap(async (req, res) => res.json(shows.setKids(req.params.id, !!req.body.on))));
  app.put('/api/shows/:id/size', noKids, wrap(async (req, res) => res.json(shows.setSize(req.params.id, req.body.size))));
  app.put('/api/shows/:id/season/:season', noKids, wrap(async (req, res) => res.json(await shows.setSeason(req.params.id, req.params.season, !!req.body.on))));
  app.put('/api/shows/:id/episode/:ep', noKids, wrap(async (req, res) => res.json(await shows.setEpisode(req.params.id, req.params.ep, !!req.body.on))));

  // ---- where you left off (shared by every device) ----
  app.get('/api/progress', (req, res) => res.json(progress.get(String(req.query.keys || '').split(',').filter(Progress.valid).slice(0, 2000))));
  app.put('/api/progress/:key', (req, res) => {
    if (!Progress.valid(req.params.key)) return res.status(400).json({ error: 'Bad key' });
    res.json(progress.set(req.params.key, req.body || {}));
  });

  app.delete('/api/continue/:kind/:id', (req, res) => {
    if (!['movies', 'series'].includes(req.params.kind) || !/^\d{1,12}$/.test(req.params.id)) return res.status(400).json({ error: 'Bad title' });
    res.json({ ok: progress.dismiss(req.params.kind, req.params.id) > 0 });
  });

  // ---- schedules ----
  app.get('/api/schedules', (req, res) => res.json(scheduler.list()));
  app.post('/api/schedules', wrap(async (req, res) => res.json(await scheduler.add(req.body))));
  app.delete('/api/schedules/:id', (req, res) => res.json({ ok: scheduler.remove(req.params.id) }));

  // ---- movies: upcoming / in theaters / streaming, and the auto-download watchlist ----
  const movieAudience = (m) => audienceOf({ cert: m.certification, genres: m.genreIds });
  const decorate = async (items, req) => {
    if (locked(req)) items = items.filter((m) => !m.adult && curator.certAllowed(m.certification, true));
    const lib = vod.cachedLibrary();
    if (!lib && cfg.get().source.type === 'xtream') vod.library().catch(() => {});   // warm in background
    return items.map((m) => {
      const w = watchlist.get(m.id);
      const v = lib ? findMatch(m, lib.items) : null;
      return { ...m, onProvider: v ? v.name : null, watch: w ? w.status : null, kids: w ? !!w.kids : null, audience: movieAudience(m) };
    });
  };
  app.get('/api/movies/info/:id', wrap(async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!(id > 0)) return res.status(400).json({ error: 'Invalid movie id' });
    const m = await tmdb.details(id);
    if (!curator.certAllowed(m.certification, locked(req))) return blocked(res);
    const lib = await vod.library().catch(() => null);
    const v = lib && findMatch(m, lib.items);
    const w = watchlist.get(m.id);
    res.json({ ...m, onProvider: v ? v.name : null, provider: v ? { id: v.streamId, ext: v.ext } : null, watch: w ? w.status : null, kids: w ? !!w.kids : null, audience: movieAudience(m) });
  }));
  app.get('/api/movies', wrap(async (req, res) => {
    const kind = ['theaters', 'upcoming', 'streaming'].includes(req.query.list) ? req.query.list : 'upcoming';
    if (!tmdb.configured()) return res.json({ needsKey: true, items: [] });
    const all = await tmdb.list(kind);
    const open = req.query.unfiltered === '1';
    const kept = await Promise.all(all.map((m) => open || releaseShown(m.id)));
    const items = await decorate(all.filter((m, i) => kept[i]), req);
    const left = await decorate(all.filter((m, i) => !kept[i]), req);   // counted after parental controls
    res.json({ items, hidden: left.length, filter: open ? 'all' : releaseFilter(), region: tmdb.region(), libraryLoaded: cfg.get().source.type !== 'xtream' || !!vod.cachedLibrary() });
  }));
  app.get('/api/movies/search', wrap(async (req, res) => {
    if (!tmdb.configured()) return res.json({ needsKey: true, items: [] });
    const q = String(req.query.q || '').trim();
    res.json({ items: q ? await decorate(await tmdb.search(q), req) : [] });
  }));
  app.get('/api/watchlist', (req, res) => res.json({ items: watchlist.list(), status: watchlist.status() }));
  app.post('/api/watchlist', noKids, wrap(async (req, res) => res.json(await watchlist.add(req.body.tmdbId, { kids: req.body.kids }))));
  app.put('/api/watchlist/:id/kids', noKids, wrap(async (req, res) => res.json(watchlist.setKids(req.params.id, !!req.body.on))));
  app.delete('/api/watchlist/:id', (req, res) => res.json({ ok: watchlist.remove(req.params.id, { deleteFile: req.query.deleteFile === '1' }) }));
  app.post('/api/watchlist/:id/retry', (req, res) => res.json({ ok: watchlist.retry(req.params.id) }));
  app.post('/api/watchlist/check', wrap(async (req, res) => res.json(await watchlist.check())));
  app.get('/dl/movie/:id', noKids, (req, res) => {
    const f = watchlist.resolve(req.params.id);
    if (!f) return res.status(404).end();
    if (req.query.download) return res.download(f);
    res.sendFile(f);
  });

  // ---- live HLS for the web player ----
  async function sendLivePlaylist(id, req, res) {
    const s = await live.ensure(id);
    const f = await live.waitPlaylist(s);
    if (!f) {
      const detail = s.err.trim().split('\n').pop() || (s.proc.exitCode === null ? 'no picture from the provider within 30 seconds' : 'ffmpeg stopped');
      live.abandon(s);
      return res.status(502).json({ error: 'Stream failed to start', detail });
    }
    live.touch(id);
    res.set({ 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
    res.send(tokenizePlaylist(fs.readFileSync(f, 'utf8'), typeof req.query.t === 'string' ? req.query.t : ''));
  }
  function sendLiveSegment(id, file, res) {
    if (!SEGMENT.test(file)) return res.status(404).end();
    const dir = live.dirFor(id);
    if (!dir) return res.status(404).end();
    live.touch(id);
    res.set('Cache-Control', 'no-store');
    res.sendFile(path.join(dir, file), (err) => { if (err && !res.headersSent) res.status(404).end(); });
  }
  app.get('/live/:id/index.m3u8', wrap(async (req, res) => {
    if (locked(req)) { const ch = await sources.getChannel(req.params.id); if (ch && isAdultName(ch.cat)) return blocked(res); }
    return sendLivePlaylist(req.params.id, req, res);
  }));
  app.get('/live/:id/:file', (req, res) => sendLiveSegment(req.params.id, req.params.file, res));

  // Direct provider link for one channel, for sharing with other players (VLC, TiviMate…).
  // It contains the provider login, so it is only handed to signed-in users and only on request.
  app.get('/api/share/:id', admin, wrap(async (req, res) => {
    const ch = await sources.getChannel(req.params.id);
    if (!ch) return res.status(404).json({ error: 'Unknown channel' });
    res.json({ url: await sources.streamUrl(ch.id), name: ch.name });
  }));

  // ---- watch movies / episodes in the browser ----
  // key = "m-<movieId>" or "e-<episodeId>"; direct = provider file passed through (seekable), hls = ffmpeg-converted fallback
  // While parental controls are on, an episode must name its show (?s=<seriesId>) and belong to it, and the show must be allowed.
  const vodSource = async (req) => {
    const m = /^([me])-(\d+)$/.exec(req.params.key);
    if (!m) throw new Error('Bad id');
    const kids = locked(req);
    if (m[1] === 'm') {
      const mv = await vod.movie(m[2]);
      if (kids && !await curator.playable('movies', mv, true)) return null;
      return { url: vod.movieUrl(mv), ext: mv.ext };
    }
    if (kids) {
      const sid = /^\d{1,12}$/.test(String(req.query.s || '')) ? String(req.query.s) : '';
      if (!sid || !await seriesOk(req, sid)) return null;
      const show = await vod.series(sid);
      if (!show.seasons.some((se) => se.episodes.some((e) => e.id === m[2]))) return null;
    }
    const ext = /^[a-z0-9]{2,5}$/i.test(req.query.ext || '') ? req.query.ext : 'mp4';
    return { url: vod.episodeUrl({ id: m[2], ext }), ext };
  };
  const MIME = { mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska' };
  app.get('/vodplay/:key/direct', wrap(async (req, res) => {
    const src = await vodSource(req);
    if (!src) return blocked(res);
    const ac = new AbortController();
    res.on('close', () => ac.abort());
    const headers = { 'User-Agent': cfg.get().userAgent };
    if (req.headers.range) headers.Range = req.headers.range;
    const up = await fetch(src.url, { headers, signal: ac.signal });
    if (!up.ok && up.status !== 206) return res.status(502).json({ error: `Provider replied HTTP ${up.status}` });
    res.status(up.status);
    res.set('Content-Type', MIME[src.ext.toLowerCase()] || up.headers.get('content-type') || 'application/octet-stream');
    for (const h of ['content-length', 'content-range', 'accept-ranges']) if (up.headers.get(h)) res.set(h, up.headers.get(h));
    Readable.fromWeb(up.body).on('error', () => res.destroy()).pipe(res);
  }));
  app.get('/vodplay/:key/index.m3u8', wrap(async (req, res) => {
    const src = await vodSource(req);
    if (!src) return blocked(res);
    const s = await live.ensureVod(req.params.key, src.url);
    s.last = Date.now();
    const f = await live.waitPlaylist(s, 45000);
    if (!f) return res.status(502).json({ error: 'Could not convert this video', detail: s.err.split('\n').pop() });
    res.set({ 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
    res.send(tokenizePlaylist(fs.readFileSync(f, 'utf8'), typeof req.query.t === 'string' ? req.query.t : ''));
  }));
  app.get('/vodplay/:key/:file', (req, res) => {
    if (!SEGMENT.test(req.params.file)) return res.status(404).end();
    const s = live.vod.get(req.params.key);
    if (!s) return res.status(404).end();
    s.last = Date.now();
    res.sendFile(path.join(s.dir, req.params.file), (err) => { if (err && !res.headersSent) res.status(404).end(); });
  });

  // ---- settings / system ----
  app.get('/api/settings', (req, res) => {
    const c = JSON.parse(JSON.stringify(cfg.get()));
    delete c.sessionSecret; delete c.remote;
    c.source.passwordSet = !!c.source.password; c.source.password = '';
    c.webPasswordSet = !!c.webPassword; c.webPassword = '';
    c.tmdbKeySet = !!c.tmdbKey; c.tmdbKey = '';
    c.parental = curator.parentalPublic(req);   // never the PIN hash
    c.vodRegion = curator.region(); c.vodMainstream = curator.mainstream();
    c.releaseFilter = releaseFilter();
    c.vodRegions = REGIONS; c.vodMainstreams = Object.keys(MAINSTREAM);
    res.json(c);
  });
  app.put('/api/settings', admin, wrap(async (req, res) => {
    const p = { ...req.body };
    delete p.sessionSecret; delete p.remote;   // remote access has its own admin endpoint
    delete p.parental; delete p.vodRegions; delete p.vodMainstreams;   // parental controls need the PIN: PUT /api/parental
    if (p.vodRegion !== undefined && !REGIONS.includes(p.vodRegion)) p.vodRegion = 'us';
    if (p.vodMainstream !== undefined && !(p.vodMainstream in MAINSTREAM)) p.vodMainstream = 'mainstream';
    if (p.releaseFilter !== undefined && !RELEASE_FILTERS.includes(p.releaseFilter)) p.releaseFilter = 'studios';
    if (p.autoUpdate !== undefined) p.autoUpdate = !!p.autoUpdate;
    if (p.source && !p.source.password) delete p.source.password;      // blank = keep
    if (p.webPassword === '') delete p.webPassword;                    // blank = keep
    if (p.clearWebPassword) { p.webPassword = ''; p.webUsername = ''; delete p.clearWebPassword; }
    if (p.webUsername !== undefined) p.webUsername = String(p.webUsername).trim().slice(0, 64);
    if (p.tmdbKey === '' || p.tmdbKey === undefined) delete p.tmdbKey;  // blank = keep
    else p.tmdbKey = String(p.tmdbKey).trim();
    if (p.tmdbRegion !== undefined) p.tmdbRegion = /^[A-Za-z]{2}$/.test(String(p.tmdbRegion).trim()) ? String(p.tmdbRegion).trim().toUpperCase() : 'US';
    if (p.movieCheckHours !== undefined) p.movieCheckHours = Math.min(48, Math.max(0.25, +p.movieCheckHours || 3));
    delete p.webPasswordSet; delete p.tmdbKeySet;
    if (p.source) delete p.source.passwordSet;
    if (p.tvCheckHours !== undefined) p.tvCheckHours = Math.min(48, Math.max(0.25, +p.tvCheckHours || 3));
    if (p.tvNaming !== undefined && !['standard', 'short', 'episode'].includes(p.tvNaming)) p.tvNaming = 'standard';
    if (p.tvMonitor !== undefined && !(p.tvMonitor in MONITOR)) p.tvMonitor = 'all';
    if (p.tvNewSeasons !== undefined && !(p.tvNewSeasons in NEW_SEASONS)) p.tvNewSeasons = 'all';
    for (const k of ['tvSeasonFolders', 'tvSpecials', 'tvUnmonitorDeleted']) if (p[k] !== undefined) p[k] = !!p[k];
    for (const k of ['tvDir', 'kidsMovieDir', 'kidsTvDir']) if (p[k] !== undefined) p[k] = String(p[k]).trim();
    if (p.tvSize !== undefined && !SIZES.includes(p.tvSize)) p.tvSize = '';
    if (p.shrinkGB !== undefined) p.shrinkGB = Math.min(100, Math.max(0, +p.shrinkGB || 0));
    if (p.clearTmdbKey) p.tmdbKey = '';
    delete p.clearTmdbKey;
    cfg.update(p);
    sources.invalidate(); epg.invalidate(); vod.invalidate(); tmdb.invalidate(); discover.invalidate(); movieDiscover.invalidate(); browse.invalidate();
    ffmpeg = findFfmpeg(cfg.get().ffmpegPath);
    if ((p.webPassword || p.webUsername !== undefined) && (principal(req) || {}).kind !== 'remote') setAuthCookie(res);   // keep the current browser logged in
    res.json({ ok: true, restartNeeded: p.port !== undefined || p.listenAll !== undefined });
  }));
  app.get('/api/system', (req, res) => res.json({
    ffmpeg: ffmpeg && ffmpeg.version, ffmpegPath: ffmpeg && ffmpeg.path,
    encoders: ffmpeg ? listEncoders(ffmpeg.path) : [],
    port: server.address().port, platform: process.platform, serverName: remote.name(),
    ...buildInfo(),
  }));

  // ---- remote access (admin) ----
  const remoteSettings = () => {
    const r = { tunnel: tunnel.provider(), publicUrl: '', cloudflaredPath: '', tailscaleMode: 'funnel', tailscalePath: '', website: '', serverName: '', ...(cfg.get().remote || {}) };
    r.cloudflareTokenSet = !!r.cloudflareToken; delete r.cloudflareToken;
    r.tunnel = tunnel.provider();
    return r;
  };
  app.get('/api/remote', admin, (req, res) => res.json({
    cloud: remote.status(), tunnel: tunnel.status(), settings: remoteSettings(), providers: PROVIDERS,
    roles: ROLES, you: principal(req),
  }));
  app.put('/api/remote/settings', admin, wrap(async (req, res) => {
    const b = req.body || {};
    const before = { ...(cfg.get().remote || {}) };
    const next = { ...before };
    if (b.tunnel !== undefined) { if (!PROVIDERS.includes(b.tunnel)) return res.status(400).json({ error: 'Unknown tunnel type' }); next.tunnel = b.tunnel; }
    if (b.publicUrl !== undefined) {
      const u = cleanUrl(b.publicUrl);
      if (b.publicUrl && !/^https:\/\//.test(u)) return res.status(400).json({ error: 'The public address must start with https://' });
      next.publicUrl = u;
    }
    if (b.website !== undefined) {
      const w = String(b.website || '').trim() ? cleanUrl(b.website) : '';
      if (w && !/^https:\/\//.test(w) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(w)) return res.status(400).json({ error: 'The website must be an https:// address' });
      next.website = w;
    }
    if (b.cloudflareToken) next.cloudflareToken = String(b.cloudflareToken).trim();
    if (b.clearCloudflareToken) next.cloudflareToken = '';
    for (const k of ['cloudflaredPath', 'tailscalePath', 'serverName']) if (b[k] !== undefined) next[k] = String(b[k] || '').trim().slice(0, 500);
    if (b.tailscaleMode !== undefined) next.tailscaleMode = b.tailscaleMode === 'serve' ? 'serve' : 'funnel';
    cfg.update({ remote: next });
    const changed = (keys) => keys.some((k) => String(before[k] || '') !== String(next[k] || ''));
    if (changed(['website'])) await remote.restart();
    if (changed(['tunnel', 'publicUrl', 'cloudflareToken', 'cloudflaredPath', 'tailscaleMode', 'tailscalePath', 'website'])) await tunnel.restart();
    remote.syncSoon();
    res.json({ ok: true, cloud: remote.status(), tunnel: tunnel.status(), settings: remoteSettings() });
  }));
  app.post('/api/remote/sync', admin, wrap(async (req, res) => { await remote.restart(); res.json({ cloud: remote.status(), tunnel: tunnel.status() }); }));
  app.post('/api/remote/tunnel/restart', admin, wrap(async (req, res) => { await tunnel.restart(); res.json(tunnel.status()); }));
  app.post('/api/remote/pairing', admin, wrap(async (req, res) => res.json(await remote.createPairing((req.body || {}).role))));
  app.delete('/api/remote/pairing', admin, wrap(async (req, res) => { await remote.cancelPairing(); res.json({ ok: true }); }));
  app.delete('/api/remote/members/:uid', admin, wrap(async (req, res) => res.json({ ok: await remote.removeMember(req.params.uid) })));
  app.put('/api/remote/members/:uid', admin, (req, res) => res.json({ ok: remote.setRole(req.params.uid, (req.body || {}).role) }));

  // ---- updates ----
  app.get('/api/update', (req, res) => res.json({ ...updater.status(), busy: busyReason() }));
  app.post('/api/update/check', admin, wrap(async (req, res) => res.json(await updater.check())));
  app.post('/api/update/install', admin, wrap(async (req, res) => { await updater.install({ force: !!(req.body || {}).force }); res.json({ ok: true }); }));

  // ---- folder picker for the web app (it cannot open a native dialog on the server) ----
  app.get('/api/fs', wrap(async (req, res) => res.json(await listDirs(req.query.path))));

  const listenPort = port !== undefined ? port : cfg.get().port;
  const host = cfg.get().listenAll ? '0.0.0.0' : '127.0.0.1';
  server = await new Promise((resolve, reject) => {
    const s = app.listen(listenPort, host, () => resolve(s));
    s.once('error', reject);
  });
  server.requestTimeout = 0;

  tunnel.start();
  remote.start().catch(() => {});
  updater.start();

  return {
    port: server.address().port, desktopToken, cfg, recorder, remote, tunnel, updater, busyReason,
    async shutdown() {
      updater.stop();
      await remote.stop().catch(() => {});
      await tunnel.stop().catch(() => {});
      scheduler.shutdown(); live.shutdown(); downloads.shutdown(); watchlist.shutdown(); shows.shutdown(); progress.shutdown(); vod.meta.shutdown();
      await recorder.stopAll();
      server.close();
    },
  };
}

module.exports = { start };
