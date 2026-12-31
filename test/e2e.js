'use strict';
// End-to-end: mock provider -> PrimeTV server -> record 12s -> live HLS -> verify output with ffprobe-ish checks.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { startMock, FILE_SIZE, fileByte } = require('./mock-xtream');
const { parseVodName, findMatch, Meta } = require('../server/vod');
const { Curator, onUsTv, categoryRegion, titleRegion, isAdultName, certLevel } = require('../server/curate');
const { parseProbe, plan } = require('../server/shrink');
process.env.PRIMETV_TMDB_BASE = 'http://127.0.0.1:9099/tmdb/3';
const { start } = require('../server');
const { findFfmpeg } = require('../server/ffmpeg');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stampOf = (ms) => { const d = new Date(ms), p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}-${p(d.getMinutes())}`; };
const ok = (c, m) => { if (!c) { console.error('FAIL:', m); process.exitCode = 1; } else console.log('ok  -', m); };

(async () => {
  const ff = findFfmpeg('');
  if (!ff) throw new Error('ffmpeg not found');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ltv-e2e-'));
  const mock = await startMock(9099, ff.path);
  let app = await start({ dataDir: path.join(tmp, 'data'), port: 0 });
  let base = `http://127.0.0.1:${app.port}`;
  const j = async (u, o) => (await fetch(base + u, o)).json();
  const post = (u, body, method = 'POST') => j(u, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  await post('/api/settings', { source: { type: 'xtream', server: 'http://127.0.0.1:9099', username: 'u', password: 'p' },
    recordDir: path.join(tmp, 'rec'), recordQuality: 'balanced' }, 'PUT');

  const ch = await j('/api/channels?q=test');
  ok(ch.total === 1 && ch.items[0].name === 'Test Pattern HD', 'channel search');
  ok(!JSON.stringify(ch).includes('"p"'), 'no credentials leak in channel list');
  const epg = await j('/api/epg/1');
  ok(epg[0] && epg[0].title === 'Test Show', 'EPG decode');

  const r = await post('/api/record', { channelId: '1', minutes: 0.2 });
  ok(r.id, 'recording started');
  // live HLS while recording (second ffmpeg on the provider)
  const t0 = Date.now();
  const m3u8 = await fetch(`${base}/live/2/index.m3u8`);
  const text = await m3u8.text();
  ok(m3u8.status === 200 && text.includes('#EXTM3U'), `live HLS playlist ready in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  const seg = text.split('\n').find((l) => l.endsWith('.ts'));
  const sr = await fetch(`${base}/live/2/${seg}`);
  ok(sr.status === 200 && (await sr.arrayBuffer()).byteLength > 1000, 'live segment served');

  for (let i = 0; i < 40; i++) { const s = await j('/api/record/status'); if (!s.active.length) break; await sleep(1000); }
  const list = await j('/api/recordings');
  ok(list.length === 1 && list[0].size > 50000, `recording saved: ${list[0] && list[0].name} (${list[0] && Math.round(list[0].size / 1024)} KB)`);
  const probe = spawnSync(ff.path, ['-hide_banner', '-i', path.join(tmp, 'rec', list[0].name)], { encoding: 'utf8' }).stderr;
  ok(/Video: h264/.test(probe) && /Audio: aac/.test(probe), 'output is H.264/AAC');
  ok(/Duration: 00:00:(0[89]|1\d)/.test(probe), 'duration ~12s: ' + (probe.match(/Duration: [\d:.]+/) || [''])[0]);
  const rng = await fetch(`${base}/rec/${encodeURIComponent(list[0].name)}`, { headers: { Range: 'bytes=0-99' } });
  ok(rng.status === 206, 'HTTP range playback (seeking)');

  // TV guide (XMLTV) + category hiding + scheduling from a guide entry
  let g;
  for (let i = 0; i < 30; i++) { g = await j('/api/guide?hours=6'); if (!g.loading) break; await sleep(500); }
  ok(g.rows && g.rows.length === 1 && g.rows[0].name === 'Test Pattern HD', 'guide lists only channels that have data');
  const p0 = g.rows[0].progs[0];
  ok(p0.t.includes('& Friends') && p0.d.startsWith('Episode #'), 'XMLTV entities decoded');
  const nowMs = Date.now();
  const cur = g.rows[0].progs.find((p) => p.s <= nowMs && p.e > nowMs);
  ok(cur && cur.e - cur.s === 1800000, 'timezone offset parsed (a programme is airing now)');
  ok((await j('/api/guide?only=0')).rows.length === 2, 'channels without guide data shown when requested');
  await post('/api/categories/hidden', { hidden: ['Other'] }, 'PUT');
  ok((await j('/api/guide?only=0')).rows.length === 1, 'hidden categories excluded from guide');
  await post('/api/categories/hidden', { hidden: [] }, 'PUT');

  // favorites: stored server-side, listed as a pseudo-category even with no guide data, ignoring hidden categories
  await j('/api/favorites/2', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{"on":true}' });
  ok(JSON.stringify(await j('/api/favorites')) === '["2"]', 'favorite saved');
  await post('/api/categories/hidden', { hidden: ['Other'] }, 'PUT');
  const fg = await j('/api/guide?cat=__fav__');
  ok(fg.rows.length === 1 && fg.rows[0].name === 'Second Channel' && fg.rows[0].progs.length === 0, 'favorites guide lists the channel even without guide data or in a hidden category');
  await post('/api/categories/hidden', { hidden: [] }, 'PUT');
  await j('/api/favorites/2', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{"on":false}' });
  ok((await j('/api/favorites')).length === 0, 'favorite removed');
  const e1 = await j('/api/epg/1');
  ok(e1.length > 3 && e1[0].title.includes('& Friends'), 'player EPG uses the XMLTV guide (hours ahead)');

  await post('/api/settings', { padBeforeMin: 0, padAfterMin: 0 }, 'PUT');
  const sch = await post('/api/schedules', { channelId: '1', start: new Date(Date.now() + 2000).toISOString(), end: new Date(Date.now() + 60000).toISOString(), title: 'Scheduled Test' });
  ok(sch.id, 'programme scheduled');
  let started = null;
  for (let i = 0; i < 40 && !started; i++) { await sleep(1000); started = (await j('/api/record/status')).active[0]; }
  ok(started && started.title === 'Scheduled Test', 'scheduler started the recording on time');
  // Wait for real data (ffmpeg probes the input for a few seconds first) instead of a fixed delay.
  for (let i = 0; i < 40; i++) { const a = (await j('/api/record/status')).active[0]; if (!a || a.bytes > 50000) break; await sleep(500); }
  if (started) await post(`/api/record/${started.id}/stop`, {});
  for (let i = 0; i < 20; i++) { if (!(await j('/api/record/status')).active.length) break; await sleep(500); }
  const list2 = await j('/api/recordings');
  ok(list2.some((r) => r.name.includes('Scheduled Test') && r.size > 20000), 'scheduled recording file saved with program title');

  // ---- catch-up: the provider's archive of past programmes ----
  const chs = (await j('/api/channels')).items;
  ok(chs.find((c) => c.id === '1').archive === 2 && chs.find((c) => c.id === '2').archive === 0, 'catch-up days read from the provider (tv_archive)');
  const SLOT = 1800000, slotNow = Math.floor(Date.now() / SLOT) * SLOT;
  let gPast;
  for (let i = 0; i < 60; i++) { gPast = await j(`/api/guide?from=${slotNow - 5 * 3600000}&hours=2`); if (!gPast.loading) break; await sleep(500); }
  ok(gPast.rows.length === 1 && gPast.rows[0].archive === 2 && gPast.rows[0].progs.length >= 4, 'guide keeps hours-old programmes on a catch-up channel');
  const cu = await j('/api/catchup/1');
  ok(cu.archive === 2 && cu.items.length >= 10 && cu.items.every((x, i) => !i || x.start < cu.items[i - 1].start), 'catch-up list for a channel, newest first');
  ok(cu.items[0].airing && cu.items[0].title === 'On Now', 'the programme on now is listed (start over)');
  const arch2 = cu.items.find((x) => x.start === slotNow - 2 * SLOT);
  ok(arch2 && arch2.title === 'Archived 2' && arch2.archived === true && arch2.desc === 'From the archive', "provider's own archive list wins over the guide");
  ok(cu.items.some((x) => x.archived === null && /& Friends/.test(x.title)), 'older guide programmes fill in the archive window');
  ok((await j('/api/catchup/2')).archive === 0 && (await j('/api/catchup/2')).items.length === 0, 'channel without catch-up has no archive');
  ok(!JSON.stringify(cu).includes('/u/p/'), 'no credentials leak in the catch-up list');

  // watch from the archive: the provider is asked for the right minute in its own time zone
  const tsWant = (ms) => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms)).map((x) => [x.type, x.value])); return `${p.year}-${p.month}-${p.day}:${p.hour}-${p.minute}`; };
  mock.timeshift.length = 0;
  const cs = arch2.start, ce = arch2.end;
  const cp = await fetch(`${base}/catchup/1/${cs}/${ce}/index.m3u8`);
  const cpText = await cp.text();
  ok(cp.status === 200 && cpText.includes('#EXTM3U') && cpText.includes('seg_'), 'catch-up programme plays (converted to HLS)');
  ok(mock.timeshift[0] && mock.timeshift[0].minutes === 30 && mock.timeshift[0].start === tsWant(cs) && mock.timeshift[0].id === '1', `provider timeshift asked for ${tsWant(cs)} (New York time), 30 minutes`);
  const cseg = cpText.split('\n').find((l) => l.endsWith('.ts'));
  const csr = await fetch(`${base}/catchup/1/${cs}/${ce}/${cseg}`);
  ok(csr.status === 200 && (await csr.arrayBuffer()).byteLength > 1000, 'catch-up segment served');
  ok((await fetch(`${base}/catchup/1/${cs}/${ce}/..%2Fconfig.json`)).status === 404, 'catch-up segment path traversal blocked');
  const cbad = async (u) => { const r = await fetch(base + u); return { status: r.status, error: (await r.json().catch(() => ({}))).error || '' }; };
  ok(/older than the 2-day archive/.test((await cbad(`/catchup/1/${slotNow - 3 * 86400000}/${slotNow - 3 * 86400000 + SLOT}/index.m3u8`)).error), 'too old for the archive: refused with the reason');
  ok(/no catch-up archive/.test((await cbad(`/catchup/2/${cs}/${ce}/index.m3u8`)).error), 'channel without catch-up refused');
  ok((await cbad(`/catchup/1/${cs + 1234}/${ce}/index.m3u8`)).status === 400, 'catch-up start must be a whole minute');
  // the provider answers with an empty stream (all its connections in use): a clear error, and the next try starts afresh
  const bs = slotNow - 3 * SLOT, be = bs + SLOT;
  mock.busy = true;
  const busy = await fetch(`${base}/catchup/1/${bs}/${be}/index.m3u8`);
  const busyBody = await busy.json().catch(() => ({}));
  ok(busy.status === 502 && /using 2 of 2 connections/.test(busyBody.detail || ''), 'archive that sends nothing: explained as the connection limit: ' + busyBody.detail);
  mock.busy = false;
  const again = await fetch(`${base}/catchup/1/${bs}/${be}/index.m3u8`);
  ok(again.status === 200 && (await again.text()).includes('seg_'), 'the next try plays once a connection is free');
  const so = cu.items[0];
  mock.timeshift.length = 0;
  // The server reads the clock while handling the request: a minute can tick over before the test reads it again.
  const soBefore = Math.ceil((Date.now() - so.start) / 60000);
  const sor = await fetch(`${base}/catchup/1/${so.start}/${so.end}/index.m3u8`);
  const soAfter = Math.ceil((Date.now() - so.start) / 60000);
  const soMin = mock.timeshift[0] && mock.timeshift[0].minutes;
  ok(sor.status === 200 && soMin >= soBefore && soMin <= soAfter, `start over: replays the programme on now up to the present (${soMin} min)`);

  // record from the archive
  mock.archiveSeconds = 60;
  mock.timeshift.length = 0;
  const ar = await post('/api/record', { channelId: '1', title: 'Archived 2', archive: { start: cs, end: cs + 60000 } });
  ok(ar.id && ar.archive && ar.archive.start === cs && ar.endAt === null, 'recording from the archive started');
  let arDone;
  for (let i = 0; i < 120; i++) { const s = await j('/api/record/status'); arDone = s.recent.find((x) => x.id === ar.id); if (arDone) break; await sleep(500); }
  ok(arDone && arDone.status === 'done' && arDone.archive.done >= 55, `archive recording finished (${arDone && arDone.archive.done}s saved)`);
  ok(arDone && !/bitrate=|speed=|progress=/.test(arDone.note || ''), 'no ffmpeg progress line shown as a note: ' + (arDone && arDone.note));
  const arName = arDone && arDone.files[0];
  ok(arName && arName.startsWith('Archived 2 - ') && arName.includes(stampOf(cs)), `named after the programme and when it aired: ${arName}`);
  const arProbe = arName ? spawnSync(ff.path, ['-hide_banner', '-i', path.join(tmp, 'rec', arName)], { encoding: 'utf8' }).stderr : '';
  ok(/Video: h264/.test(arProbe) && /Duration: 00:0(0:5\d|1:0\d)/.test(arProbe), 'archive recording is the whole minute: ' + (arProbe.match(/Duration: [\d:.]+/) || [''])[0]);
  ok(mock.timeshift.length === 1 && mock.timeshift[0].minutes === 1, 'one provider request for an archive that arrived whole');

  // the provider's archive stops short: keep what arrived, resume from the right minute, then give up with a note
  mock.archiveSeconds = 8;
  mock.timeshift.length = 0;
  const ar2 = await post('/api/record', { channelId: '1', title: 'Short Archive', archive: { start: cs, end: cs + 120000 } });
  let ar2Done;
  for (let i = 0; i < 120; i++) { const s = await j('/api/record/status'); ar2Done = s.recent.find((x) => x.id === ar2.id); if (ar2Done) break; await sleep(500); }
  ok(ar2Done && ar2Done.status === 'done' && /archive ended at 0:08 of 2:00/.test(ar2Done.note || ''), "archive that stops short: kept, with a note (" + (ar2Done && ar2Done.note) + ')');
  ok(mock.timeshift.length === 4 && mock.timeshift.every((t) => t.start === tsWant(cs) && t.minutes === 2), 'resumed from the minute it stopped in, then gave up after 3 tries that added nothing');
  ok(ar2Done && ar2Done.files.length === 1 && fs.existsSync(path.join(tmp, 'rec', ar2Done.files[0])), 'the part that did arrive is saved as one file');
  ok(!fs.existsSync(path.join(tmp, 'rec', '.parts')) || !fs.readdirSync(path.join(tmp, 'rec', '.parts')).length, 'no leftover pieces');
  mock.busy = true;
  const ar3 = await post('/api/record', { channelId: '1', title: 'Busy', archive: { start: cs, end: cs + 60000 } });
  let ar3Done;
  for (let i = 0; i < 80; i++) { const s = await j('/api/record/status'); ar3Done = s.recent.find((x) => x.id === ar3.id); if (ar3Done) break; await sleep(500); }
  mock.busy = false;
  ok(ar3Done && ar3Done.status === 'failed' && /using 2 of 2 connections/.test(ar3Done.error), 'archive recording at the connection limit fails with the reason: ' + (ar3Done && ar3Done.error));
  const badRec = await post('/api/record', { channelId: '2', archive: { start: cs, end: ce } });
  ok(/no catch-up archive/.test(badRec.error || ''), 'recording from a channel without catch-up refused');
  mock.archiveSeconds = 8;

  // ---- VOD: movies, series, box-office sort, downloads ----
  const dlDir = path.join(tmp, 'dl');
  // vodMainstream 'all' here: these tests are about the whole library; the filters have their own tests below.
  await post('/api/settings', { downloadDir: dlDir, tmdbKey: 'testkey', tmdbBase: 'http://127.0.0.1:9099/tmdb', vodMainstream: 'all' }, 'PUT');
  ok(!JSON.stringify(await j('/api/settings')).includes('testkey'), 'TMDB key not exposed by settings API');
  const mcats = await j('/api/vod/categories?kind=movies');
  ok(mcats.length === 2 && mcats[0].count >= 1, 'movie categories');
  await post('/api/vod/categories/hidden', { kind: 'movies', hidden: [mcats[0].name] }, 'PUT');
  ok((await j('/api/vod/categories?kind=movies')).length === 1 && (await j('/api/vod/items?kind=movies')).total === 3 - mcats[0].count
    && (await j('/api/vod/items?kind=series')).total === 1, 'hidden movie category left out; tv shows unaffected');
  await post('/api/vod/categories/hidden', { kind: 'movies', hidden: [] }, 'PUT');
  let mv;
  for (let i = 0; i < 20; i++) { mv = await j('/api/vod/items?kind=movies&sort=boxoffice'); if (!mv.boxoffice.pending) break; await sleep(300); }
  mv = await j('/api/vod/items?kind=movies&sort=boxoffice');
  ok(mv.total === 3 && mv.items[0].name === 'Big Blockbuster' && mv.items[0].gross === 463000000, 'movies sorted by box office (tmdb id)');
  ok(mv.items[1].name === 'Small Drama' && mv.items[1].gross === 12000000, 'box office found by title search when no tmdb id');
  ok(mv.items[2].gross === null, 'unknown box office sorts last');
  ok((await j('/api/vod/items?kind=movies&sort=rating')).items[0].name === 'Small Drama', 'sort by rating');
  ok((await j('/api/vod/items?kind=movies&q=gem')).total === 1, 'movie search');
  ok(!JSON.stringify(mv).includes('"p"'), 'no credentials leak in movie list');
  const sr1 = await j('/api/vod/items?kind=series');
  ok(sr1.total === 1, 'series list');
  const show = await j('/api/vod/series/7');
  ok(show.seasons.length === 2 && show.seasons[0].episodes.length === 2, 'series seasons/episodes');
  const air = await j('/api/vod/series/7/airdates');
  ok(show.seasons[0].episodes[0].airDate === '2021-01-05' && JSON.stringify(air) === '{"601":"2022-02-08"}', 'air dates the provider lacks come from TMDB');

  const waitDl = async (n) => { let d; for (let i = 0; i < 40; i++) { d = await j('/api/downloads'); if (d.jobs.length >= n && d.jobs.every((x) => x.status === 'done' || x.status === 'failed')) break; await sleep(250); } return d; };
  await post('/api/downloads', { type: 'movie', id: mv.items[0].id });
  let d = await waitDl(1);
  ok(d.jobs[0].status === 'done' && d.files.some((f) => f.rel === 'Movies/Big Blockbuster (2003).mp4' && f.size === 300000), 'movie downloaded with Plex-style name');
  const q2 = await post('/api/downloads', { type: 'season', seriesId: '7', season: 1 });
  ok(q2.queued === 2, 'season queues 2 episodes');
  await post('/api/downloads', { type: 'series', seriesId: '7' });
  d = await waitDl(4);
  ok(d.files.some((f) => f.rel === 'TV Shows/Space Show/Season 01/Space Show - S01E02 - Orbit.mp4') && d.files.some((f) => f.rel.endsWith('Season 02/Space Show - S02E01 - Return.mkv')), 'show episodes saved by season');
  ok(d.files.length === 4 && d.jobs.every((x) => x.status === 'done'), 'whole-show download completes without duplicates');
  const dlr = await fetch(`${base}/dl?f=${encodeURIComponent('Movies/Big Blockbuster (2003).mp4')}`);
  ok(dlr.status === 200, 'downloaded file served');
  ok((await fetch(`${base}/dl?f=${encodeURIComponent('../config.json')}`)).status === 404, 'download path traversal blocked');
  await j('/api/downloads/file?f=' + encodeURIComponent('Movies/Big Blockbuster (2003).mp4'), { method: 'DELETE' });
  ok((await j('/api/downloads')).files.length === 3, 'downloaded file deleted');

  // watch in the browser: direct passthrough with Range, bad ids rejected
  const dr = await fetch(`${base}/vodplay/m-${mv.items[0].id}/direct`);
  ok(dr.status === 200 && dr.headers.get('content-type') === 'video/mp4' && (await dr.arrayBuffer()).byteLength === 300000, 'movie streams directly from provider');
  const dr2 = await fetch(`${base}/vodplay/e-501/direct?ext=mp4`, { headers: { Range: 'bytes=100-199' } });
  ok(dr2.status === 206 && dr2.headers.get('content-range') === 'bytes 100-299999/300000', 'episode direct stream honours Range (seeking)');
  ok((await fetch(`${base}/vodplay/x-1/direct`)).status === 500, 'bad vod key rejected');
  const hl = await fetch(`${base}/vodplay/e-601/index.m3u8?ext=mkv`);
  const hlText = await hl.text();
  ok(hl.status === 200 && hlText.includes('#EXTM3U') && hlText.includes('seg_'), 'mkv with AC3 converted to HLS for the browser');
  const hseg = hlText.split('\n').find((l) => l.endsWith('.ts'));
  const hs = await fetch(`${base}/vodplay/e-601/${hseg}`);
  ok(hs.status === 200 && (await hs.arrayBuffer()).byteLength > 1000, 'converted VOD segment served');

  // ---- where titles come from: category and title naming ----
  ok(['FR | Films', 'HINDI MOVIES', 'Movies - IT', '|AR| Series', 'K-Drama', 'Anime', 'LATINO PELICULAS', 'VOSTFR'].every((c) => categoryRegion(c) === 'foreign'), 'foreign categories recognised');
  ok(['EN - Action', 'USA Movies', 'Netflix Series', 'ENGLISH | KIDS'].every((c) => categoryRegion(c) === 'us') && ['UK Drama', 'CA | Comedy'].every((c) => categoryRegion(c) === 'english'), 'American and other English-speaking categories recognised');
  ok(['Action', '4K Movies', 'Indiana Jones Collection', 'Top 2024'].every((c) => categoryRegion(c) === 'unknown'), 'plain categories are not guessed');
  ok(titleRegion('FR - Le Film (2010)') === 'foreign' && titleRegion('|DE| Der Film') === 'foreign' && titleRegion('EN - The Matrix') === 'us' && titleRegion('French Kiss (1995)') === 'unknown' && titleRegion('TRON: Legacy') === 'unknown', 'title tags read, title words ignored');
  ok(isAdultName('XXX 18+') && isAdultName('Adults Only') && !isAdultName('Adult Swim') && !isAdultName('Kids 8+'), 'adult categories recognised (not Adult Swim)');
  ok(certLevel('PG') === 1 && certLevel('TV-MA') === 3 && certLevel('NR') === null, 'US ratings mapped to maturity levels');
  {
    // TMDB matched "60 Minutes" to the Australian show of that name, with few votes: hidden while browsing, found by name.
    const cur = new Curator({ cfg: { get: () => ({ vodRegion: 'us', vodMainstream: 'mainstream' }) }, meta: { enabled: () => true, get: () => undefined } });
    const show = { id: '1', name: 'US| 60 Minutes', cat: 'US NEWS' }, au = { votes: 40, cc: ['AU'], lang: 'en' };
    ok(cur.verdict('series', show, false, au) === 'no' && cur.verdict('series', show, false, au, { search: true }) === 'ok', 'search is not limited by the mainstream filter or TMDB countries');
    ok(cur.verdict('series', show, false, undefined) === 'pending' && cur.verdict('series', show, false, undefined, { search: true }) === 'ok', 'search does not wait for TMDB facts');
    ok(cur.verdict('series', { id: '2', name: 'FR - 60 Minutes', cat: 'US NEWS' }, false, au, { search: true }) === 'no', 'search still respects foreign title tags');
  }
  {
    // Mainstream = well-known by TMDB votes, or a show on US TV now or in the last two years ("60 Minutes" has few votes).
    const mode = { v: 'mainstream' };
    const cur = new Curator({ cfg: { get: () => ({ vodRegion: 'us', vodMainstream: mode.v }) }, meta: { enabled: () => true, get: () => undefined } });
    const show = { id: '3', name: '60 Minutes', cat: 'TV Shows' }, ago = (y) => new Date(Date.now() - y * 365 * 86400000).toISOString().slice(0, 10);
    const cbs = { votes: 90, cc: ['US'], lang: 'en', net: ['CBS'], live: true, air: ago(0.02) };
    ok(cur.verdict('series', show, false, cbs) === 'ok', 'mainstream: a low-vote show airing on a US network counts');
    ok(cur.verdict('series', show, false, { ...cbs, live: false, air: ago(1) }) === 'ok' && cur.verdict('series', show, false, { ...cbs, live: false, air: ago(5) }) === 'no', 'mainstream: aired in the last two years counts, long-ended does not');
    ok(cur.verdict('series', show, false, { ...cbs, net: [] }) === 'no' && cur.verdict('movies', show, false, cbs) === 'no', 'mainstream: no US network, or a movie, still needs the votes');
    mode.v = 'hits';
    ok(cur.verdict('series', show, false, cbs) === 'no', 'biggest hits mode still goes by votes only');
    ok(onUsTv(cbs) && !onUsTv(null) && !onUsTv({ net: ['CBS'], air: 'nonsense' }), 'onUsTv handles missing data');
  }
  {
    // TMDB show facts keep the US networks and air dates; facts saved before them are fetched again.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ltv-meta-'));
    fs.writeFileSync(path.join(dir, 'tmdb-meta.json'), JSON.stringify({ ids: { s9: { t: 1415, at: Date.now() } }, info: { 'tv:1415': { votes: 90, cc: ['US'], at: Date.now() } } }));
    let calls = 0;
    const meta = new Meta({ dataDir: dir, tmdb: { configured: () => true, find: async () => { calls++; return { vote_count: 90, origin_country: ['US'], original_language: 'en', networks: [{ name: 'CBS', origin_country: 'US' }, { name: 'ITV', origin_country: 'GB' }], last_air_date: '2026-12-07', in_production: true, status: 'Returning Series' }; } } });
    ok(meta.get('series', { id: '9' }) === undefined, 'show facts without networks count as not looked up');
    const f = await meta.lookupNow('series', { id: '9', name: '60 Minutes' });
    ok(calls === 1 && f.net.join() === 'CBS' && f.live && f.air === '2026-12-07' && meta.get('series', { id: '9' }) === f, 'show facts refetched with US networks and air dates');
  }

  // ---- region filter: a foreign title in an American-looking category ----
  mock.vod.push({ stream_id: 150, name: 'FR - Le Grand Film (2015)', category_id: '10', container_extension: 'mp4' });
  await post('/api/settings', { vodRegion: 'all' }, 'PUT');
  ok((await j('/api/vod/items?kind=movies')).total === 4, 'everything listed with the region filter off');
  await post('/api/settings', { vodRegion: 'us' }, 'PUT');
  ok((await j('/api/vod/items?kind=movies')).total === 3 && (await j('/api/vod/items?kind=movies&q=grand')).total === 0, 'non-American title hidden in United States mode');
  mock.vod.splice(mock.vod.findIndex((v) => v.stream_id === 150), 1);
  await post('/api/settings', { vodRegion: 'us' }, 'PUT');   // drops the cached library

  // ---- mainstream filter (TMDB vote counts) ----
  await post('/api/settings', { vodMainstream: 'mainstream' }, 'PUT');
  ok((await j('/api/settings')).vodMainstream === 'mainstream', 'mainstream filter saved');
  let ms;
  for (let i = 0; i < 40; i++) { ms = await j('/api/vod/items?kind=movies'); if (!ms.checking) break; await sleep(250); }
  ok(ms.total === 1 && ms.items[0].name === 'Big Blockbuster', 'mainstream filter keeps only well-known titles');
  // Searching by name finds a title the mainstream filter leaves out of browsing (e.g. "60 Minutes").
  const found = await j('/api/vod/items?kind=movies&q=small%20drama');
  ok(found.total === 1 && found.items[0].name === 'Small Drama' && !found.checking, 'search finds a title the mainstream filter hides while browsing');
  ok((await j('/api/vod/items?kind=movies&q=small.drama')).total === 1 && (await j('/api/vod/items?kind=series&q=SPACE%20SHOW')).total === 1, 'search ignores case and punctuation');
  ok((await j('/api/vod/items?kind=movies&q=no%20such%20title')).total === 0, 'search still finds nothing for a title the provider lacks');

  // ---- a search explains itself: titles inside the typed words, and matches the filters left out ----
  mock.vod.push({ stream_id: 151, name: 'EN - Musk (2026)', category_id: '10', container_extension: 'mp4' }, { stream_id: 152, name: 'FR - Le Grand Film (2015)', category_id: '10', container_extension: 'mp4' });
  await post('/api/settings', { vodRegion: 'us' }, 'PUT');   // drops the cached library
  const find = (q, more = '') => j(`/api/vod/items?kind=movies&q=${encodeURIComponent(q)}${more}`);
  for (const q of ['musk', 'elon musk', 'the musk documentary']) { const r = await find(q); ok(r.total === 1 && r.items[0].name === 'Musk', `"${q}" finds Musk`); }
  ok((await find('muskrat')).total === 0, 'only whole titles match inside the typed words');
  const left = await find('grand film'), shown = await find('grand film', '&unfiltered=1');
  ok(left.total === 0 && left.filtered === 1 && shown.total === 1, 'search counts matches the region filter left out, and shows them on request');
  await post('/api/vod/categories/hidden', { kind: 'movies', hidden: ['Action'] }, 'PUT');
  const hid = await find('musk');
  ok(hid.total === 0 && hid.filtered === 1 && (await find('musk', '&unfiltered=1')).total === 1, 'search counts matches in hidden categories');
  ok((await j('/api/vod/items?kind=movies&unfiltered=1')).items.every((m) => m.cat !== 'Action'), 'browsing without a search ignores unfiltered');
  await post('/api/vod/categories/hidden', { kind: 'movies', hidden: [] }, 'PUT');
  mock.vod.splice(mock.vod.findIndex((x) => x.stream_id === 151), 2);
  await post('/api/settings', { vodRegion: 'us' }, 'PUT');

  // ---- Netflix-style home ----
  await j('/api/progress/m-100', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pos: 600, dur: 6000 }) });
  await j('/api/progress/e-502', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pos: 60, dur: 1200, show: '7', label: 'S1E2' }) });
  const home = await j('/api/vod/browse?kind=movies');
  const row = (h, id) => (h.rows || []).find((r) => r.id === id);
  ok(home.hero && home.hero.name === 'Big Blockbuster' && /bbw\.jpg$/.test(home.hero.backdrop) && home.hero.id === '100', 'movies home: featured title with a backdrop, from the provider');
  ok(row(home, 'trending') && row(home, 'trending').items[0].rank === 1 && row(home, 'trending').items.length === 1, 'movies home: top 10 row ranked, only titles the provider has');
  ok(!home.rows.some((r) => r.items.some((c) => c.name === 'Small Drama')), 'movies home leaves out titles that are not mainstream');
  ok(row(home, 'continue') && row(home, 'continue').items[0].id === '100' && Math.abs(row(home, 'continue').items[0].progress - 0.1) < 0.01, 'movies home: continue watching with progress');
  ok(row(home, 'g28') && row(home, 'g28').title === 'Action' && row(home, 'recent'), 'movies home: genre rows and new on your provider');
  const thome = await j('/api/vod/browse?kind=series');
  ok(row(thome, 'trending') && row(thome, 'trending').items[0].id === '7' && row(thome, 'continue').items[0].resume === 'S1E2', 'tv home: top 10 and continue watching the show');
  ok(!JSON.stringify(home).includes('/u/p/') && !JSON.stringify(thome).includes('/u/p/'), 'no credentials leak in the home rows');
  await post('/api/settings', { vodMainstream: 'all' }, 'PUT');

  // ---- parental controls ----
  const H = (tok) => ({ headers: { 'X-Luxxe-Unlock': tok } });
  ok((await post('/api/parental', { enabled: true }, 'PUT')).error, 'parental controls need a PIN');
  ok((await post('/api/parental', { enabled: true, newPin: '12', level: 'older' }, 'PUT')).error, 'PIN must be 4-8 digits');
  let pc = await post('/api/parental', { enabled: true, newPin: '2468', level: 'older' }, 'PUT');
  ok(pc.enabled && pc.locked && pc.pinSet && pc.level === 'older', 'parental controls on, this device locked');
  ok(!JSON.stringify(await j('/api/settings')).match(/pinHash|pinSalt/) && !JSON.stringify(pc).match(/pinHash|pinSalt/), 'PIN never returned');
  await post('/api/settings', { parental: { enabled: false } }, 'PUT');
  ok((await j('/api/parental')).enabled, 'parental controls cannot be switched off through general settings');
  ok((await post('/api/parental', { enabled: false }, 'PUT')).error && (await j('/api/parental')).enabled, 'changing parental controls needs the PIN');
  let kids;
  for (let i = 0; i < 40; i++) { kids = await j('/api/vod/items?kind=movies'); if (!kids.checking) break; await sleep(250); }
  ok(kids.total === 0, 'older kids: PG-13, R and unrated movies hidden');
  ok((await j('/api/vod/items?kind=series')).total === 1, 'older kids: TV-PG show listed');
  ok((await fetch(`${base}/api/vod/movie/101`)).status === 403 && (await fetch(`${base}/vodplay/m-100/direct`)).status === 403, 'blocked movie cannot be opened or played');
  ok((await j('/api/vod/browse?kind=movies')).rows.every((r) => !r.items.length || r.id === 'none'), 'movies home empty for older kids');
  ok((await fetch(`${base}/vodplay/e-501/direct?ext=mp4`)).status === 403, 'episode without its show refused while locked');
  ok((await fetch(`${base}/vodplay/e-501/direct?ext=mp4&s=7`)).status === 200, 'episode of an allowed show plays');
  ok((await fetch(`${base}/vodplay/e-999/direct?ext=mp4&s=7`)).status === 403, 'episode that is not in the named show refused');
  ok((await fetch(`${base}/api/downloads`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"type":"movie","id":"100"}' })).status === 403, 'no downloads while locked');
  ok((await j('/api/movies/search?q=a')).items.length === 0, 'release lists and search hide unrated or too-mature movies while locked');
  pc = await post('/api/parental', { pin: '2468', level: 'teens' }, 'PUT');
  ok(pc.level === 'teens' && (await j('/api/vod/items?kind=movies')).total === 1 && (await fetch(`${base}/vodplay/m-100/direct`)).status === 200, 'teens: PG-13 allowed, R still blocked');
  ok((await fetch(`${base}/vodplay/m-101/direct`)).status === 403, 'teens: R-rated movie refused');
  ok((await post('/api/parental/unlock', { pin: '0000' })).error === 'Wrong PIN', 'wrong PIN refused');
  const un = await post('/api/parental/unlock', { pin: '2468' });
  ok(un.token && un.expiresAt > Date.now() + 3 * 3600000, 'PIN unlocks this device for a few hours');
  ok((await j('/api/vod/items?kind=movies', H(un.token))).total === 3 && (await j('/api/parental', H(un.token))).locked === false, 'unlocked device sees everything');
  ok((await fetch(`${base}/vodplay/m-101/direct?pu=${encodeURIComponent(un.token)}`)).status === 200, 'unlock token works on video links');
  ok((await j('/api/movies/search?q=a', H(un.token))).items.length === 1, 'unlocked device sees every search result');
  ok((await j('/api/vod/items?kind=movies', { headers: { 'X-Pulse-Unlock': un.token } })).total === 3, 'unlock token also accepted as X-Pulse-Unlock');
  ok((await j('/api/vod/items?kind=movies', H(un.token.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'))))).total === 1, 'tampered unlock token ignored');
  await post('/api/parental', { pin: '2468', lockAll: true }, 'PUT');
  ok((await j('/api/parental', H(un.token))).locked, '"lock every device" voids unlock tokens');
  for (let i = 0; i < 5; i++) await post('/api/parental/unlock', { pin: '1111' });
  const lockedOut = await fetch(`${base}/api/parental/unlock`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"pin":"2468"}' });
  ok(lockedOut.status === 429, 'repeated wrong PINs lock unlocking for a while');
  ok((await fetch(`${base}/api/parental/reset`, { method: 'POST', headers: { 'X-Forwarded-For': '203.0.113.5' } })).status !== 200, 'PIN cannot be reset from another device');
  pc = await post('/api/parental/reset', {});
  ok(!pc.enabled && !pc.pinSet && !pc.locked && (await j('/api/vod/items?kind=movies')).total === 3, 'forgotten PIN reset from the server PC turns parental controls off');

  // movie info panel: TMDB first, the provider's own data otherwise
  const i1 = await j('/api/vod/movie/100');
  ok(i1.plot === 'A very big film.' && i1.director === 'Dee Rector' && i1.cast === 'Star One' && i1.runtime === 136 && /abc123XYZ00$/.test(i1.trailer), 'movie info from TMDB');
  await post('/api/settings', { clearTmdbKey: true }, 'PUT');
  const i2 = await j('/api/vod/movie/100');
  ok(i2.plot === 'The provider plot.' && i2.cast === 'Provider Cast' && i2.runtime === 90, 'movie info from the provider without a TMDB key');
  ok(!JSON.stringify(i2).includes('/u/p/'), 'no credentials leak in movie info');

  // ---- the download queue survives closing the app ----
  const gem = path.join(dlDir, 'Movies', 'Unknown Gem.mp4');
  mock.hold = true;
  await post('/api/downloads', { type: 'movie', id: '102' });
  for (let i = 0; i < 40 && !(fs.existsSync(gem + '.part') && fs.statSync(gem + '.part').size > 0); i++) await sleep(100);
  await app.shutdown();
  mock.hold = false; mock.ranges.length = 0;
  ok(fs.existsSync(gem + '.part'), 'closing the app keeps the partial download');
  app = await start({ dataDir: path.join(tmp, 'data'), port: 0 });
  base = `http://127.0.0.1:${app.port}`;
  d = await waitDl(1);
  ok(d.jobs.some((x) => x.rel.endsWith('Unknown Gem.mp4') && x.status === 'done') && d.jobs.length >= 5, 'queue and history restored after restart');
  ok(mock.ranges.includes('bytes=100000-') && fs.readFileSync(gem).equals(Buffer.alloc(300000, 7)), 'interrupted download resumed where it stopped');

  // a partial file nothing owns (e.g. left by an older version) can be resumed or deleted
  fs.unlinkSync(gem);
  fs.writeFileSync(gem + '.part', Buffer.alloc(5000, 7));
  fs.writeFileSync(path.join(dlDir, 'Movies', 'Gone.mkv.part'), 'x');
  d = await j('/api/downloads');
  ok(d.partials.length === 2 && d.partials.every((p) => p.resumable), 'unfinished downloads are listed');
  await post('/api/downloads/partial/resume', { f: 'Movies/Unknown Gem.mp4.part' });
  d = await waitDl(1);
  ok(fs.existsSync(gem) && fs.statSync(gem).size === 300000 && mock.ranges.includes('bytes=5000-'), 'unfinished download resumed');
  ok(/Could not find/.test((await post('/api/downloads/partial/resume', { f: 'Movies/Gone.mkv.part' })).error), 'unknown partial reported clearly');
  await j('/api/downloads/partial?f=' + encodeURIComponent('Movies/Gone.mkv.part'), { method: 'DELETE' });
  ok((await j('/api/downloads')).partials.length === 0, 'unfinished download deleted');

  // ---- shrinking large downloads ----
  const info = parseProbe(['  Duration: 02:00:00.50, start: 0.000000, bitrate: 55000 kb/s',
    '  Stream #0:0(eng): Video: hevc (Main 10), yuv420p10le(tv, bt2020nc/bt2020/smpte2084), 3840x2160',
    '  Stream #0:1(eng): Audio: truehd, 48000 Hz, 7.1, s32 (24 bit)', '  Stream #0:2(eng): Subtitle: subrip',
    '  Stream #0:3(eng): Subtitle: hdmv_pgs_subtitle', '  Stream #0:4: Video: mjpeg, yuvj420p (attached pic)'].join('\n'));
  ok(info.video === 0 && info.hdr && info.audio[0].channels === 8 && info.subs.join() === '2', 'reads video, HDR, surround audio and text subtitles');
  const bits = plan(info, 5e9);
  const planned = (bits.videoK + bits.audio.reduce((n, a) => n + a.kbps, 0)) * 1000 * info.duration / 8;
  ok(planned > 4.5e9 && planned <= 5e9, `2 hour movie planned at ${(planned / 1e9).toFixed(2)} GB`);

  await post('/api/settings', { shrinkGB: 0.0001 }, 'PUT');
  fs.unlinkSync(gem);
  await post('/api/downloads', { type: 'movie', id: '102' });
  const waitIdle = async () => { let x; for (let i = 0; i < 240; i++) { x = await j('/api/downloads'); if (x.jobs.every((y) => y.status === 'done' || y.status === 'failed' || y.status === 'cancelled')) break; await sleep(250); } return x; };
  d = await waitIdle();
  ok(/original kept/.test(d.jobs[0].note) && fs.statSync(gem).size === 300000, 'a file that cannot be re-encoded is kept as it was');

  await post('/api/settings', { shrinkGB: 0.001 }, 'PUT');
  const big = path.join(dlDir, 'Movies', 'Shrink Me.mkv');
  const srt = path.join(tmp, 'a.srt');
  fs.writeFileSync(srt, '1\n00:00:01,000 --> 00:00:03,000\nhello\n');
  const made = spawnSync(ff.path, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=10', '-f', 'lavfi', '-i', 'sine=duration=10', '-i', srt,
    '-map', '0', '-map', '1', '-map', '2', '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '4M', '-minrate', '4M', '-maxrate', '4M', '-bufsize', '1M', '-x264-params', 'nal-hrd=cbr', '-c:a', 'ac3', '-ac', '6', '-c:s', 'srt', '-y', big]);
  const before = made.status === 0 ? fs.statSync(big).size : 0;
  ok(before > 2e6, `test movie created (${(before / 1e6).toFixed(1)} MB)`);
  ok((await j('/api/downloads')).files.find((f) => f.name === 'Shrink Me.mkv').shrinkable, 'large file offered for shrinking');
  await post('/api/downloads/shrink', { f: 'Movies/Shrink Me.mkv' });
  d = await waitIdle();
  const small = big.replace(/mkv$/, 'mp4');
  const after = fs.existsSync(small) ? fs.statSync(small).size : 0;
  ok(after > 2e5 && after < 1.35e6 && !fs.existsSync(big), `shrunk to ${(after / 1e6).toFixed(2)} MB for a 1 MB target: ${d.jobs[0].note}`);
  const sp = spawnSync(ff.path, ['-hide_banner', '-i', small], { encoding: 'utf8' }).stderr;
  ok(/Video: h264/.test(sp) && /Audio: aac.*stereo/.test(sp) && /Subtitle: mov_text/.test(sp), 'shrunk file is H.264/AAC with its subtitles');
  ok(!fs.readdirSync(path.join(dlDir, 'Movies')).some((n) => n.endsWith('.part')), 'no temporary files left');
  await post('/api/settings', { shrinkGB: 0 }, 'PUT');

  // ---- movies: TMDB lists, streaming dates, watchlist auto-download ----
  const DAY = 86400000;
  await post('/api/settings', { clearTmdbKey: true, tmdbBase: '' }, 'PUT');
  mock.vod.splice(0, mock.vod.length, ...mock.releases);   // the settings change below drops the cached library
  ok((await j('/api/movies?list=upcoming')).needsKey === true, 'movies ask for a TMDB key when none is set');
  await post('/api/settings', { tmdbKey: 'wrong' }, 'PUT');
  const badKey = await fetch(`${base}/api/movies?list=upcoming`);
  ok(badKey.status === 500 && /TMDB rejected/.test((await badKey.json()).error), 'bad TMDB key reported clearly');
  await post('/api/settings', { tmdbKey: 'tmdbkey', tmdbRegion: 'us' }, 'PUT');
  const st = await j('/api/settings');
  ok(st.tmdbKeySet === true && st.tmdbKey === '' && st.tmdbRegion === 'US', 'TMDB key stored server-side, never returned; region normalised');
  await post('/api/settings', { tmdbKey: '' }, 'PUT');
  ok((await j('/api/settings')).tmdbKeySet === true, 'blank TMDB key field keeps the saved key');

  const up = (await j('/api/movies?list=upcoming')).items;
  const fut = up.find((m) => m.id === 501);
  ok(up.length === 1 && fut && fut.title === 'Future Film', 'coming to theaters: lists upcoming release only');
  ok(fut && !fut.digital && fut.digitalEstimate - fut.theatrical === 45 * DAY, 'unannounced streaming date gets a labelled ~45-day estimate');
  // release filter: "Corp Sword" is a smaller US studio's movie, "Kino" is French
  const rel = async (q = '') => { const r = await j('/api/movies?list=upcoming' + q); return [r.items.map((m) => m.id).join(), r.hidden].join('|'); };
  ok((await j('/api/settings')).releaseFilter === 'studios' && await rel() === '501|2' && await rel('&unfiltered=1') === '501,506,505|0', 'release filter: big studios by default, says how many it hid, can show all');
  await post('/api/settings', { releaseFilter: 'known' }, 'PUT');
  ok(await rel() === '501,506|1', 'release filter: smaller US studios allowed, foreign still hidden');
  await post('/api/settings', { releaseFilter: 'nonsense' }, 'PUT');
  ok((await j('/api/settings')).releaseFilter === 'studios' && (await j('/api/movies/search?q=corp')).items.length === 1, 'release filter: bad value falls back; search is never filtered');
  {
    const { releaseAllowed: allow } = require('../server/releasefilter');
    const f = (studios, x = {}) => ({ studios, cc: ['US'], lang: 'en', votes: 0, budget: 0, franchise: false, ...x });
    ok(!allow(f(['Lionsgate', '87Eleven']), 'studios', 'us') && allow(f(['Lionsgate', '87Eleven']), 'known', 'us') && allow(f(['Lionsgate'], { franchise: true }), 'studios', 'us'), 'release filter: a smaller studio needs a franchise to count as big');
    ok(allow(f(['Warner Bros. Pictures'], { cc: ['GB'] }), 'studios', 'us') && !allow(f(['Netflix'], { cc: ['KR'], lang: 'ko' }), 'studios', 'us') && allow(f(['Netflix'], { cc: ['KR'], lang: 'ko' }), 'studios', 'all'), 'release filter: UK-made studio movie kept, foreign-language one hidden');
    // the real December 2026 data these rules were tuned on
    ok(!allow(f(['87Eleven', 'Lionsgate', 'True North']), 'studios', 'us') && allow(f(['Blinding Edge Pictures']), 'studios', 'us') && allow(f(['Rovio Animation'], { cc: ['FI', 'US'], franchise: true, budget: 63e6 }), 'studios', 'us')
      && !allow(f(['Jagged Edge Productions'], { cc: ['GB'], franchise: true }), 'studios', 'us') && !allow(f(['Marflix Pictures'], { cc: ['IN'], lang: 'hi', franchise: true, budget: 47e6 }), 'studios', 'us'), 'release filter: Karōshi hidden, Remain and Angry Birds kept, cheap or foreign sequels hidden');
    ok(!allow(f(['Sony Pictures Classics']), 'studios', 'us') && !allow(f([]), 'known', 'us') && allow(f(['Tiny Co'], { budget: 90e6 }), 'studios', 'us') && allow(null, 'studios', 'us'), 'release filter: art-house arm is not the studio; budget counts; a failed lookup hides nothing');
  }
  const th = (await j('/api/movies?list=theaters')).items;
  ok(th.length === 1 && th[0].id === 502 && th[0].digital > Date.now() && th[0].certification === 'PG-13', 'in theaters: has announced streaming date (US, not GB)');
  let sm;
  for (let i = 0; i < 20; i++) { sm = await j('/api/movies?list=streaming'); if (sm.libraryLoaded && sm.items[0] && sm.items[0].onProvider) break; await sleep(500); }
  ok(sm.items.length === 2 && sm.items[0].id === 503 && sm.items[0].digital < Date.now() && sm.items[1].id === 502, 'streaming soon: recent + upcoming digital releases, by streaming date');
  ok(sm.items[0] && /^EN - Streamer \(\d{4}\)$/.test(sm.items[0].onProvider), 'already-on-provider badge picks the 1080p copy over 4K and wrong-year decoy');
  ok((await j('/api/movies/search?q=future')).items.some((m) => m.id === 501), 'search any movie');
  const ri = await j('/api/movies/info/503');
  ok(ri.runtime === 136 && ri.director === 'Dee Rector' && ri.provider && ri.provider.id === '901' && ri.digital < Date.now(), 'release info: details, dates and the provider copy');

  const waitStatus = async (id, want, secs = 30) => {
    let w;
    for (let i = 0; i < secs * 4; i++) { w = (await j('/api/watchlist')).items.find((x) => x.tmdbId === id); if (w && want.includes(w.status)) return w; await sleep(250); }
    return w;
  };
  const verifyFile = (f) => {
    const b = fs.readFileSync(f);
    if (b.length !== FILE_SIZE) return false;
    for (let i = 0; i < b.length; i += 4093) if (b[i] !== fileByte(i)) return false;
    return b[b.length - 1] === fileByte(b.length - 1);
  };
  const movieDir = path.join(dlDir, 'Movies');
  const a1 = await post('/api/watchlist', { tmdbId: 503 });
  ok(a1.status === 'waiting' && a1.title === 'Streamer', 'movie added to watchlist');
  ok((await post('/api/watchlist', { tmdbId: 503 })).tmdbId === 503 && (await j('/api/watchlist')).items.length === 1, 'adding twice does not duplicate');
  const w1 = await waitStatus(503, ['done', 'failed']);
  ok(w1 && w1.status === 'done' && w1.providerName === sm.items[0].onProvider, 'already-available movie downloaded immediately: ' + (w1 && (w1.error || w1.file)));
  ok(w1 && verifyFile(path.join(movieDir, w1.file)), 'downloaded movie is complete and byte-exact');
  ok(!fs.readdirSync(movieDir).some((n) => n.endsWith('.part')), 'no leftover .part file');
  ok((await j('/api/downloads')).files.some((f) => f.rel === 'Movies/' + w1.file), 'watchlist download shows up under Downloads');
  const dl = await fetch(`${base}/dl/movie/503`, { headers: { Range: 'bytes=0-9' } });
  ok(dl.status === 206, 'downloaded movie plays in the web player (range requests)');

  const a2 = await post('/api/watchlist', { tmdbId: 502 });
  await sleep(1500);
  ok((await waitStatus(502, ['waiting'], 1)).status === 'waiting', 'CAM copy on provider is ignored; movie keeps waiting');
  mock.vod.push({ stream_id: 903, name: '|EN| Now Showing ' + new Date(th[0].theatrical).getUTCFullYear() + ' FHD', container_extension: 'mp4' });
  const chk = await post('/api/watchlist/check', {});
  ok(chk.lastCheck > 0 && !chk.lastError, 'manual provider check ran');
  const w2 = await waitStatus(502, ['done', 'failed']);
  ok(w2 && w2.status === 'done', 'movie downloaded as soon as it appeared on the provider: ' + (w2 && (w2.error || w2.file)));
  ok(mock.hits.filter((h) => h.id === 903).some((h) => h.range && h.range !== 'bytes=0-'), 'interrupted download resumed with a Range request');
  ok(w2 && verifyFile(path.join(movieDir, w2.file)), 'resumed download is byte-exact');
  ok((await j('/api/watchlist')).status.lastCheck > 0, 'watchlist reports last check time');

  ok((await post('/api/watchlist', { tmdbId: 'abc' })).error, 'invalid movie id rejected');
  const rm = await fetch(`${base}/api/watchlist/502?deleteFile=1`, { method: 'DELETE' });
  ok((await rm.json()).ok && !fs.existsSync(path.join(movieDir, w2.file)), 'remove with deleteFile deletes the movie file');
  ok((await fetch(`${base}/dl/movie/502`)).status === 404, 'removed movie no longer served');

  // title matching rules
  const yr = (n) => parseVodName(n);
  ok(yr('EN - Dune: Part Two (2024) [4K]').title === 'dune part two' && yr('EN - Dune: Part Two (2024) [4K]').year === 2024, 'parses "EN - Title (Year) [4K]"');
  ok(findMatch({ id: 1, title: 'TRON: Legacy', year: 2010 }, [{ p: yr('TRON: Legacy (2010)') }]), 'title with a colon is not mistaken for a tag');
  ok(!findMatch({ id: 1, title: 'Dune', year: 2021 }, [{ p: yr('EN - Dune (1984)') }]), 'remake with a different year not matched');
  ok(findMatch({ id: 7, title: 'Whatever', year: 2020 }, [{ tmdb: '7', p: yr('Totally Different Name') }]), 'provider tmdb id match wins');
  ok(!findMatch({ id: 1, title: 'Big Movie', year: 2026 }, [{ p: yr('Big.Movie.2026.HDTS.x264') }]), 'telesync rips skipped');

  // ---- TV shows: own download folder, Sonarr-style monitoring, watch progress ----
  const tvDir = path.join(tmp, 'tv');
  const S1 = 'Space Show/Season 01/Space Show - S01E01 - Pilot.mp4';
  await post('/api/settings', { tvDir }, 'PUT');
  let ss = await j('/api/shows/7');
  ok(ss.show === null && Object.values(ss.episodes).every((x) => x.status === 'downloaded' && !x.monitored), 'episodes downloaded before the TV folder moved are still found');
  ok((await fetch(`${base}/dl?f=${encodeURIComponent('TV Shows/' + S1)}`)).status === 200, 'old TV downloads still play after the folder moved');
  fs.rmSync(path.join(dlDir, 'TV Shows'), { recursive: true, force: true });
  ok((await j('/api/shows/7')).episodes['501'].status === 'unmonitored', 'deleted episode no longer counted');

  const waitTv = async (pred) => { let x; for (let i = 0; i < 60; i++) { x = await j('/api/shows/7'); if (pred(x.episodes)) break; await sleep(250); } return x; };
  let add = await post('/api/shows', { id: '7', monitor: 'latest' });
  ok(add.monitor === 'latest' && add.seasons['1'] === false && add.seasons['2'] === true && add.queued === 1, 'monitor latest season: only season 2 queued');
  ss = await waitTv((e) => e['601'].status === 'downloaded');
  ok(ss.episodes['601'].status === 'downloaded' && ss.episodes['501'].status === 'unmonitored' && ss.show.counts.downloaded === 1,
    'monitored episode downloaded; unmonitored ones left alone');
  ok(fs.existsSync(path.join(tvDir, 'Space Show', 'Season 02', 'Space Show - S02E01 - Return.mkv')), 'episodes saved in the TV show folder');
  ok(!fs.existsSync(path.join(dlDir, 'TV Shows')), 'nothing written to the movie download folder');
  d = await j('/api/downloads');
  ok(d.files.some((f) => f.rel === 'TV Shows/Space Show/Season 02/Space Show - S02E01 - Return.mkv') && d.jobs.some((x) => x.origin === 'shows'), 'TV folder listed under Downloads; job marked as from a monitored show');
  ok((await fetch(`${base}/dl?f=${encodeURIComponent('TV Shows/../../config.json')}`)).status === 404 && (await fetch(`${base}/dl?f=${encodeURIComponent('TV Shows/../dl/x')}`)).status === 404, 'TV folder path traversal blocked');

  // the provider adds an episode to season 2 and a whole new season 3
  mock.episodes[2].push({ id: '602', episode_num: 2, title: 'Drift', season: 2, container_extension: 'mp4' });
  mock.episodes[3] = [{ id: '701', episode_num: 1, title: 'New Dawn', season: 3, container_extension: 'mp4' }];
  const tvChk = await post('/api/shows/check', {});
  ok(tvChk.queued === 2 && tvChk.lastCheck > 0, 'check finds the new episode and the new season');
  ss = await waitTv((e) => e['602'].status === 'downloaded' && e['701'].status === 'downloaded');
  ok(ss.episodes['602'].status === 'downloaded' && ss.episodes['701'].status === 'downloaded' && ss.episodes['502'].status === 'unmonitored', 'new episodes downloaded automatically');
  ok((await post('/api/shows/check', {})).queued === 0, 'nothing queued twice');

  // a different naming format does not hide episodes downloaded under the old one
  await post('/api/settings', { tvNaming: 'short', tvSeasonFolders: false }, 'PUT');
  ss = await j('/api/shows/7');
  ok(['601', '602', '701'].every((k) => ss.episodes[k].status === 'downloaded'), 'naming change: downloaded episodes still found');
  await post('/api/settings', { tvNaming: 'standard', tvSeasonFolders: true }, 'PUT');

  // deleting a downloaded episode does not bring it back (Sonarr: unmonitor deleted episodes)
  await j('/api/downloads/file?f=' + encodeURIComponent('TV Shows/Space Show/Season 03/Space Show - S03E01 - New Dawn.mp4'), { method: 'DELETE' });
  ok((await post('/api/shows/check', {})).queued === 0, 'deleted episode not downloaded again');
  ss = await j('/api/shows/7');
  ok(ss.episodes['701'].monitored === false && ss.episodes['701'].status === 'unmonitored', 'deleted episode is unmonitored');

  // switching one episode on downloads it; switching a season off stops new episodes there
  const one = await j('/api/shows/7/episode/501', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{"on":true}' });
  ok(one.queued === 1, 'monitoring one episode queues it');
  ss = await waitTv((e) => e['501'].status === 'downloaded');
  ok(ss.episodes['501'].status === 'downloaded' && ss.episodes['501'].playable && ss.episodes['501'].file === 'TV Shows/' + S1, 'episode downloaded and playable from the PC');
  const off = await j('/api/shows/7/season/2', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{"on":false}' });
  ok(off.seasons['2'] === false, 'season unmonitored');
  mock.episodes[2].push({ id: '603', episode_num: 3, title: 'Late', season: 2, container_extension: 'mp4' });
  await post('/api/shows/check', { id: '7' });
  ok((await j('/api/shows/7')).episodes['603'].status === 'unmonitored', 'new episode in an unmonitored season is skipped');

  // every Sonarr preset, applied without searching
  const preset = async (monitor, extra = {}) => { await post('/api/shows/7', { monitor, search: false, ...extra }, 'PUT'); const e = (await j('/api/shows/7')).episodes; return ['501', '502', '601', '602', '603', '701'].filter((k) => e[k].monitored).join(); };
  ok(await preset('all') === '501,502,601,602,603,701', 'preset: all episodes');
  ok(await preset('future') === '', 'preset: future episodes (none of the current ones)');
  ok(await preset('missing') === '502,603,701', 'preset: missing episodes (the ones not on disk)');
  ok(await preset('existing') === '501,502,601,602,603,701' && (await j('/api/shows/7')).show.seasons['3'] === false, 'preset: existing episodes, new ones not monitored');
  ok(await preset('pilot') === '501', 'preset: pilot');
  ok(await preset('first') === '501,502', 'preset: first season');
  ok(await preset('latest') === '701', 'preset: latest season');
  ok(await preset('recent') === '601,602,603,701', 'preset: recent (old air dates skipped, unknown dates kept)');
  ok(await preset('none') === '', 'preset: none');
  mock.episodes[4] = [{ id: '801', episode_num: 1, title: 'Four', season: 4, container_extension: 'mp4' }];
  await post('/api/shows/7', { monitor: 'future', newSeasons: 'none' }, 'PUT');
  await post('/api/shows/check', { id: '7' });
  ok((await j('/api/shows/7')).episodes['801'].monitored === false, 'new season skipped when "monitor new seasons" is off');
  delete mock.episodes[4];
  const ml = await j('/api/shows');
  ok(ml.items.length === 1 && ml.items[0].counts.total === 7 && ml.status.everyHours === 3 && ml.options.monitor.pilot, 'my shows list with counts, schedule and options');
  ok((await post('/api/shows', { id: '999' })).error, 'unknown show rejected');

  // ---- tv discovery: popular / current shows, limited to the provider ----
  const dc = await j('/api/vod/discover');
  const dsp = dc.items[0];
  ok(dc.items.length === 1 && dsp.provider.id === '7' && dsp.name === 'Space Show' && dc.checked === 2, 'discovery lists only shows the provider has');
  ok(dsp.trending === 1 && dsp.popularRank === 1 && dsp.airing && dsp.recent && !dsp.isNew && dsp.rating === 8.2, 'discovery: trending rank, airing now, not a new series');
  ok(dsp.lastEp.season === 2 && dsp.lastEp.num === 1 && dsp.nextEp.num === 2 && dsp.status === 'Returning Series' && dsp.network === 'Orbit TV', 'discovery: latest and next episode');
  ok(dc.counts.trending === 1 && dc.counts.new === 0 && (await j('/api/vod/discover?filter=new')).items.length === 0 && (await j('/api/vod/discover?filter=airing&sort=latest')).items.length === 1, 'discovery filters and sorts');

  // ---- show / hide VOD categories ----
  await post('/api/vod/categories/hidden', { kind: 'series', hidden: ['Sci-Fi'] }, 'PUT');
  ok((await j('/api/vod/categories?kind=series')).length === 0 && (await j('/api/vod/categories?kind=series&all=1'))[0].hidden === true, 'hidden series category flagged, left out of the dropdown');
  ok((await j('/api/vod/items?kind=series')).total === 0 && (await j('/api/vod/items?kind=series&q=space')).total === 0 && (await j('/api/vod/items?kind=series&cat=Sci-Fi')).total === 1, 'hidden category left out of browsing and search, still pickable');
  ok((await j('/api/vod/discover')).items.length === 0, 'hidden category left out of discovery');
  await post('/api/vod/categories/hidden', { kind: 'series', hidden: [] }, 'PUT');
  ok((await j('/api/vod/items?kind=series')).total === 1, 'category shown again');

  // naming and season folders (Settings → tv shows)
  await post('/api/settings', { tvSeasonFolders: false, tvNaming: 'episode' }, 'PUT');
  await post('/api/downloads', { type: 'episode', seriesId: '7', episodeId: '502' });
  ss = await waitTv((e) => e['502'].status === 'downloaded');
  ok(fs.existsSync(path.join(tvDir, 'Space Show', 'S01E02 - Orbit.mp4')), 'episode naming and no season folder');
  ok(ss.episodes['501'].status === 'downloaded', 'episodes saved under the old naming still recognized');
  await post('/api/settings', { tvSeasonFolders: true, tvNaming: 'standard' }, 'PUT');
  ok((await j('/api/settings')).tvDir === tvDir, 'TV folder saved in settings');
  ok(!(await j('/api/shows/7', { method: 'DELETE' })).error && (await j('/api/shows')).items.length === 0, 'stop monitoring');
  ok(fs.existsSync(path.join(tvDir, 'Space Show', 'Season 01', 'Space Show - S01E01 - Pilot.mp4')), 'stopping keeps downloaded episodes');

  // ---- kids: suggested from rating and genres, saved in folders of their own ----
  {
    const { audienceOf } = require('../server/audience');
    const kid = (o) => audienceOf(o).kids;
    ok(kid({ cert: 'TV-Y7', kind: 'series' }) && kid({ cert: 'G', genres: [16] }) && kid({ cert: 'PG', genres: [10751] }) && kid({ cat: 'Kids' }) && kid({ genres: [16, 10751] }), 'kids suggested: kids ratings, family films, kids categories');
    ok(!kid({ cert: 'PG-13', genres: [10751] }) && !kid({ cert: 'TV-MA', cat: 'Cartoons', genres: [16], kind: 'series' }) && !kid({ cert: 'TV-PG', genres: [16, 10751], cat: 'Cartoons', kind: 'series' })
      && !kid({ cert: 'G', genres: [99] }) && !kid({ cat: 'Drama' }) && !kid({}), 'not suggested: teen and adult ratings, sitcom cartoons, documentaries, unknown titles');
    const put = (url, body) => post(url, body, 'PUT');
    const idle = async () => { let x; for (let i = 0; i < 60; i++) { x = await j('/api/downloads'); if (x.jobs.every((y) => !['queued', 'downloading'].includes(y.status))) break; await sleep(250); } return x; };
    const kidsTv = path.join(tmp, 'kids-tv'), tvEp = path.join('Space Show', 'Season 01', 'Space Show - S01E01 - Pilot.mp4');
    await post('/api/settings', { kidsTvDir: ` ${kidsTv} ` }, 'PUT');
    ok((await j('/api/settings')).kidsTvDir === kidsTv, 'kids folder saved in settings');
    mock.vod.push({ stream_id: 905, name: 'EN - Cartoon Time (2020)', container_extension: 'mp4', tmdb: '504', category_id: '10' });
    await post('/api/refresh', {}); await j('/api/vod/items?kind=movies');

    const au = await j('/api/vod/audience?kind=movies&id=905');
    ok(au.kids && au.rating === 'G' && /family/.test(au.reason), 'audience looked up: ' + au.reason);
    ok((await j('/api/vod/audience?kind=movies&id=nope')).error, 'unknown title reported');
    ok((await post('/api/downloads', { type: 'movie', id: '905' })).kids === true, 'nothing chosen: the suggestion is used');
    let k = await idle();
    ok(k.files.some((f) => f.rel === 'Kids Movies/Cartoon Time (2020).mp4') && fs.existsSync(path.join(dlDir, 'Kids Movies', 'Cartoon Time (2020).mp4')), 'kids movie saved in Kids Movies');
    ok((await fetch(`${base}/dl?f=${encodeURIComponent('Kids Movies/Cartoon Time (2020).mp4')}`)).status === 200, 'kids movie served');
    const again = await post('/api/downloads', { type: 'movie', id: '905', kids: false });
    ok(!again.kids && again.jobs[0].status === 'done' && again.jobs[0].note === 'already downloaded in Kids Movies', 'a copy in the other folder is not downloaded twice');

    // a monitored show saved with the kids shows; earlier episodes in the normal folder still count
    const before = await j('/api/shows/7');
    ok(before.episodes['501'].status === 'downloaded', 'episode in the normal folder');
    fs.rmSync(path.join(tvDir, tvEp));
    const mk = await post('/api/shows', { id: '7', monitor: 'pilot', kids: true });
    await idle();
    ok(mk.kids && mk.queued === 1 && fs.existsSync(path.join(kidsTv, tvEp)) && !fs.existsSync(path.join(tvDir, tvEp)), 'monitored kids show saved in the kids folder');
    let sk = await j('/api/shows/7');
    ok(sk.episodes['501'].status === 'downloaded' && sk.episodes['501'].file.startsWith('Kids TV Shows/') && sk.episodes['502'].status === 'downloaded', 'episodes found in both folders');
    ok((await put('/api/shows/7/kids', { on: false })).kids === false && (await post('/api/shows/check', { id: '7' })).queued === 0, 'switching kids off keeps what is there, nothing downloaded again');
    ok((await j('/api/shows/7')).episodes['501'].status === 'downloaded', 'episode in the kids folder still recognized');
    await j('/api/downloads/file?f=' + encodeURIComponent('Kids TV Shows/Space Show/Season 01/Space Show - S01E01 - Pilot.mp4'), { method: 'DELETE' });
    ok(!fs.existsSync(path.join(kidsTv, 'Space Show')) && fs.existsSync(kidsTv), 'deleting prunes empty show folders, not the kids folder');
    await j('/api/shows/7', { method: 'DELETE' });

    // watchlist: suggested when added, changeable until the download starts
    const wk = await post('/api/watchlist', { tmdbId: 504 });
    ok(wk.kids === true, 'watchlist: kids suggested');
    const wd = await waitStatus(504, ['done', 'failed']);
    ok(wd.status === 'done' && fs.existsSync(path.join(dlDir, 'Kids Movies', wd.file)) && (await fetch(`${base}/dl/movie/504`)).status === 200, 'watchlist kids movie saved and served from Kids Movies');
    ok(/already/.test((await put('/api/watchlist/504/kids', { on: false })).error), 'folder is fixed once downloaded');
    const w5 = await post('/api/watchlist', { tmdbId: 501, kids: true });
    ok(w5.kids && (await put('/api/watchlist/501/kids', { on: false })).kids === false, 'watchlist: your choice wins and can be changed while waiting');
    ok((await j('/api/movies/info/501')).kids === false, 'release info carries the choice');
    for (const id of [501, 504]) await j(`/api/watchlist/${id}?deleteFile=1`, { method: 'DELETE' });
    mock.vod.pop();
  }

  // where you left off, shared by every device
  const pg = (k, body) => j('/api/progress/' + k, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  let pp = await pg('e-501', { pos: 120, dur: 1500 });
  ok(pp.pos === 120 && !pp.watched, 'progress saved');
  pp = await pg('e-501', { pos: 1450, dur: 1500 });
  ok(pp.watched, 'counted as watched near the end');
  ok((await pg('e-502', { watched: true })).watched && !(await pg('e-502', { watched: false })).watched, 'mark watched / not watched');
  const gp = await j('/api/progress?keys=e-501,e-502,m-1,bad');
  ok(gp['e-501'].pos === 1450 && gp['e-502'] && !gp['m-1'] && !gp.bad, 'progress read back');
  ok((await fetch(`${base}/api/progress/x-1`, { method: 'PUT' })).status === 400, 'bad progress key rejected');

  // version info
  const sys = await j('/api/system');
  ok(sys.version === require('../package.json').version && sys.commit && sys.environment, `version info exposed: ${sys.version} ${sys.commit} ${sys.environment}`);

  // auth + LAN guard
  await post('/api/settings', { webPassword: 'secret' }, 'PUT');
  ok((await fetch(`${base}/api/channels`)).status === 401, 'API locked once password set');
  const bad = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"password":"x"}' });
  ok(bad.status === 401, 'wrong password rejected');
  const good = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"password":"secret"}' });
  let cookie = good.headers.get('set-cookie').split(';')[0];
  ok((await fetch(`${base}/api/channels`, { headers: { cookie } })).status === 200, 'login grants access');
  ok((await fetch(`${base}/api/watchlist`)).status === 401 && (await fetch(`${base}/dl/movie/503`)).status === 401, 'movies API and downloads require login');
  // optional web username
  await fetch(`${base}/api/settings`, { method: 'PUT', headers: { 'Content-Type': 'application/json', cookie }, body: JSON.stringify({ webUsername: 'Brian' }) });
  ok((await fetch(`${base}/api/channels`, { headers: { cookie } })).status === 401, 'changing the username signs old sessions out');
  ok((await (await fetch(`${base}/api/auth`)).json()).usernameSet === true, 'login page knows a username is needed');
  const login = (body) => fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  ok((await login({ password: 'secret' })).status === 401 && (await login({ username: 'bob', password: 'secret' })).status === 401, 'wrong or missing username rejected');
  const good2 = await login({ username: 'brian', password: 'secret' });
  ok(good2.status === 200, 'username + password signs in (username not case-sensitive)');
  cookie = good2.headers.get('set-cookie').split(';')[0];
  const j2 = async (u) => (await fetch(base + u, { headers: { cookie } })).json();

  // ---- copy a channel's direct provider link (signed-in users only) ----
  ok((await fetch(`${base}/api/share/2`)).status === 401, 'provider link needs login');
  const sh = await j2('/api/share/2');
  ok(sh.url === 'http://127.0.0.1:9099/live/u/p/2.ts' && sh.name === 'Second Channel', 'direct provider link for the channel');
  const ac = new AbortController(), pr = await fetch(sh.url, { signal: ac.signal });
  const first = await pr.body.getReader().read(); ac.abort();   // a live stream never ends: one chunk is enough
  ok(pr.status === 200 && first.value && first.value.length > 0, 'provider link plays straight from the provider');
  ok((await fetch(`${base}/api/share/nope`, { headers: { cookie } })).status === 404, 'unknown channel has no link');

  // ---- installable app (PWA): the browser fetches these before anyone signs in ----
  const get = async (p) => { const r = await fetch(base + p); return { status: r.status, type: r.headers.get('content-type') || '', body: Buffer.from(await r.arrayBuffer()) }; };
  const man = await get('/manifest.webmanifest');
  const mf = JSON.parse(man.body);
  ok(man.status === 200 && /manifest\+json/.test(man.type) && mf.display === 'standalone' && mf.start_url === '/', 'web app manifest served');
  for (const icon of mf.icons) {
    const r = await get(icon.src);
    ok(r.status === 200 && r.type === 'image/png' && `${r.body.readUInt32BE(16)}x${r.body.readUInt32BE(20)}` === icon.sizes, `icon ${icon.src} is ${icon.sizes}`);
  }
  const worker = await get('/sw.js');
  ok(worker.status === 200 && /javascript/.test(worker.type), 'service worker served from the site root');
  ok((await get('/offline.html')).status === 200 && (await get('/icons/apple-touch-icon.png')).status === 200, 'offline page and iPhone icon served');

  // the service worker: offline page when the PC cannot be reached, hands off video and data
  const handlers = {}, offlinePage = { status: 200, offline: true };
  let answer = () => Promise.reject(new TypeError('offline'));
  require('vm').runInNewContext(worker.body.toString(), {
    URL, Promise, location: { origin: base }, fetch: (r) => answer(r),
    self: { addEventListener: (n, f) => { handlers[n] = f; } }, caches: { match: async () => offlinePage },
  });
  const ask = (p, mode = 'navigate') => { let out = null; handlers.fetch({ request: { url: base + p, method: 'GET', mode }, respondWith: (v) => { out = v; } }); return out; };
  ok((await ask('/')) === offlinePage, 'offline page when the PC is unreachable');
  answer = async () => ({ status: 530 });
  ok((await ask('/')) === offlinePage, 'offline page when a tunnel reports the PC is down');
  answer = async () => ({ status: 200 });
  ok((await ask('/')).status === 200, 'live page used when the PC answers');
  ok(['/api/channels', '/dl?f=x', '/live/1/index.m3u8', '/rec/a.mp4', '/vodplay/x', '/catchup/1/2/3/index.m3u8'].every((p) => ask(p) === null) && ask('/app.js', 'no-cors') === null, 'data, video and app files are never intercepted');

  await app.shutdown(); mock.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(process.exitCode ? 'FAILED' : 'ALL PASSED');
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error(e); process.exit(1); });
