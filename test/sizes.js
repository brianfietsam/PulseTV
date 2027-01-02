'use strict';
// Smaller files: sizes by running time for new episodes (setting, per show, per download) and for files already on disk.
// Run: node test/sizes.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { startMock } = require('./mock-xtream');
const { plan, levelBytes } = require('../server/shrink');
const PORT = 9096;
const { start } = require('../server');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ok = (c, m) => { if (!c) { console.error('FAIL:', m); process.exitCode = 1; } else console.log('ok  -', m); };
const SEC = 6;

(async () => {
  // ---- bitrates ----
  const info = (n) => ({ duration: 2700, audio: Array.from({ length: n }, (_, i) => ({ index: i + 1, channels: 6 })) });
  for (const [k, n] of [['high', 2], ['medium', 3], ['small', 2]]) {
    const target = levelBytes(k, 2700), b = plan(info(n), target), total = (b.videoK + b.audio.reduce((t, a) => t + a.kbps, 0)) * 1000 * 2700 / 8;
    ok(b.audio.length === n && total <= target && total > target * 0.9, `${k}: a 45 minute episode with ${n} languages keeps them, planned at ${(total / 1e9).toFixed(2)} GB`);
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ptv-sizes-')), media = path.join(tmp, 'media'), dataDir = path.join(tmp, 'data');
  // 1080p at a high bitrate: 6 seconds of it is about 9 MB; "small" allows 0.83 MB, "medium" 1.67 MB, "high" 3.33 MB.
  const src = path.join(tmp, 'src.mkv');
  const mk = (out, rate, size) => { const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=25:duration=${SEC}`, '-f', 'lavfi', '-i', `sine=duration=${SEC}`, '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', rate, '-minrate', rate, '-maxrate', rate, '-bufsize', '2M', '-x264-params', 'nal-hrd=cbr', '-c:a', 'ac3', '-y', out], { encoding: 'utf8' }); if (r.status) throw new Error(r.stderr); };
  mk(src, '12M', '1920x1080');
  const tiny = path.join(tmp, 'tiny.mkv'); mk(tiny, '400k', '320x240');
  const probe = (f) => { const t = spawnSync('ffmpeg', ['-hide_banner', '-i', f], { encoding: 'utf8' }).stderr; return { h: +(t.match(/Video: h264.*?, \d+x(\d+)/) || [])[1] }; };

  const mock = await startMock(PORT);
  mock.video = fs.readFileSync(src);
  const app = await start({ dataDir, port: 0 });
  const base = `http://127.0.0.1:${app.port}`;
  const raw = (u, method = 'GET', body) => fetch(base + u, { method, ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  const j = async (...a) => (await raw(...a)).json();
  await j('/api/settings', 'PUT', { source: { type: 'xtream', server: `http://127.0.0.1:${PORT}`, username: 'u', password: 'p' }, downloadDir: media, vodRegion: 'all', shrinkGB: 5 });
  const idle = async () => { for (let i = 0; i < 400; i++) { const d = await j('/api/downloads'); if (!d.jobs.some((x) => /queued|downloading|shrinking/.test(x.status))) return d; await sleep(150); } throw new Error('did not settle'); };
  const show = () => j('/api/shows/7');
  const fileOf = async (id) => { const e = (await show()).episodes[id]; return e.file ? path.join(media, e.file) : ''; };
  const near = (f, level) => { const s = fs.statSync(f).size, t = levelBytes(level, SEC); return s < t * 1.25 && s > t * 0.3; };

  // ---- one download, with a size ----
  ok((await show()).sizes.levels.medium && (await show()).sizes.shrinkGB === 5, 'the page gets the choices');
  await j('/api/downloads', 'POST', { type: 'episode', seriesId: '7', episodeId: '501', kids: false, size: 'small' });
  await idle();
  let f = await fileOf('501');
  ok(/\.mp4$/.test(f) && probe(f).h === 480 && near(f, 'small'), `small: 480p, ${(mock.video.length / 1e6).toFixed(1)} MB became ${(fs.statSync(f).size / 1e6).toFixed(2)} MB`);
  await j('/api/downloads', 'POST', { type: 'episode', seriesId: '7', episodeId: '502', kids: false });
  await idle();
  f = await fileOf('502');
  ok(fs.statSync(f).size === mock.video.length, 'no size picked: as in Settings (under 5 GB, so kept as it is)');

  // ---- the setting for all shows; "original" for one download overrules it ----
  await j('/api/settings', 'PUT', { tvSize: 'nonsense' });
  ok((await j('/api/settings')).tvSize === '', 'an unknown size in Settings is ignored');
  await j('/api/settings', 'PUT', { tvSize: 'high' });
  await j('/api/downloads', 'POST', { type: 'episode', seriesId: '7', episodeId: '601', kids: false });
  await j('/api/downloads', 'POST', { type: 'movie', id: '100', kids: false });
  const d1 = await idle();
  f = await fileOf('601');
  ok(probe(f).h === 1080 && near(f, 'high'), 'Settings → high: new episodes are 1080p at the smaller size');
  ok(!/shrunk/.test(d1.jobs.find((x) => /Blockbuster/.test(x.title)).note), 'movies keep their own setting');
  await j('/api/downloads/file?f=' + encodeURIComponent((await show()).episodes['601'].file), 'DELETE');
  await j('/api/downloads', 'POST', { type: 'episode', seriesId: '7', episodeId: '601', kids: false, size: 'original' });
  await idle();
  ok(fs.statSync(await fileOf('601')).size === mock.video.length, 'original picked for a download wins over Settings');
  await j('/api/downloads/file?f=' + encodeURIComponent((await show()).episodes['601'].file), 'DELETE');

  // ---- a monitored show with its own size ----
  mock.episodes['2'].push({ id: '602', episode_num: 2, title: 'Later', container_extension: 'mkv' });
  mock.slow = 1200;
  const mon = await j('/api/shows', 'POST', { id: '7', monitor: 'missing', kids: false, size: 'high' });
  ok(mon.size === 'high' && mon.queued === 2, `monitoring remembers the size; ${mon.queued} episodes queued`);
  ok((await j('/api/shows/7/size', 'PUT', { size: 'medium' })).size === 'medium', 'the size can be changed while they download');
  await idle();
  mock.slow = 0;
  const eps = (await show()).episodes, got = Object.entries(eps).filter(([id, e]) => e.status === 'downloaded' && !['501', '502'].includes(id));
  ok(got.length >= 2 && got.every(([, e]) => probe(path.join(media, e.file)).h === 720 && near(path.join(media, e.file), 'medium')), `monitored episodes already on their way follow the new size (${got.length} at 720p)`);
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'shows.json'), 'utf8'))[0];
  ok(Object.values(saved.got).every((r) => fs.existsSync(path.join(media, r))), 'the show tracks the new file names');
  ok((await j('/api/shows/check', 'POST', { id: '7' })).queued === 0, 'shrunk episodes are not downloaded again');

  // ---- files already on disk ----
  const put = (rel, from) => { const p = path.join(media, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.copyFileSync(from, p); return p; };
  const a1 = put('TV Shows/Other/Season 01/Other - S01E01.mkv', src), a2 = put('TV Shows/Other/Season 01/Other - S01E02.mkv', tiny), a3 = put('TV Shows/Otherwise/Season 01/O - S01E01.mkv', src), mv = put('Movies/Film (2020).mkv', src);
  const bad = path.join(media, 'TV Shows/Other/Season 01/Other - S01E03.mkv'); fs.writeFileSync(bad, 'not a video');
  const S = (b) => j('/api/downloads/shrink', 'POST', b);
  let r = await S({ under: ['TV Shows/Other'], size: 'small', dry: true });
  ok(r.files === 1 && r.small === 1 && r.unreadable === 1 && r.before === fs.statSync(a1).size && r.after === levelBytes('small', SEC) && !r.queued, 'a dry run says what it would save: ' + JSON.stringify(r));
  await sleep(200);
  ok(fs.existsSync(a1) && !(await j('/api/downloads')).jobs.some((x) => /shrink/.test(x.status)), 'and changes nothing');
  r = await S({ show: '7', season: 1, size: 'small', dry: true });
  ok(r.files === 1 && r.small === 1, 'one season of a show: the original is counted, the one already small is not: ' + JSON.stringify(r));
  ok((await raw('/api/downloads/shrink', 'POST', { under: ['../'], size: 'small' })).status === 404 && (await raw('/api/downloads/shrink', 'POST', { f: '../data/config.json', size: 'small' })).status === 404 && (await raw('/api/downloads/shrink', 'POST', { f: 'Movies/Film (2020).mkv', size: 'huge' })).status === 400, 'files elsewhere and unknown sizes are refused');

  await S({ under: ['TV Shows/Other'], size: 'small' });
  await S({ f: 'Movies/Film (2020).mkv', size: 'medium' });
  await idle();
  const m = (x) => x.replace(/mkv$/, 'mp4');
  ok(!fs.existsSync(a1) && probe(m(a1)).h === 480 && fs.existsSync(a2) && fs.existsSync(bad) && fs.existsSync(a3), 'only the large file of that show is replaced; damaged and small ones stay');
  ok(!fs.existsSync(mv) && probe(m(mv)).h === 720, 'a movie can be shrunk the same way');
  await S({ show: '7', season: 1, size: 'small' });
  await idle();
  ok(probe(await fileOf('502')).h === 480 && (await show()).episodes['502'].status === 'downloaded', 'a season you have is shrunk and still counts as downloaded');

  // ---- stop ----
  for (let i = 1; i < 6; i++) put(`TV Shows/Many/Season 01/Many - S01E0${i}.mkv`, src);
  ok((await S({ under: ['TV Shows/Many'], size: 'high' })).queued === 5, 'a whole show queued');
  const st = await j('/api/downloads/shrink/stop', 'POST');
  await sleep(500);
  const left = fs.readdirSync(path.join(media, 'TV Shows/Many/Season 01')), dn = await j('/api/downloads');
  ok(st.stopped >= 4 && left.length === 5 && left.filter((n) => /mkv$/.test(n)).length >= 4 && !dn.jobs.some((x) => /shrink/.test(x.status) || /Many/.test(x.title) && /cancelled/.test(x.note)), 'stop: the rest keep their originals, no leftovers');

  // ---- parental controls ----
  await j('/api/parental', 'PUT', { enabled: true, newPin: '2468', level: 'adults' });
  const no = await Promise.all([raw('/api/downloads/shrink', 'POST', { under: [''], size: 'small' }), raw('/api/downloads/shrink/stop', 'POST'), raw('/api/shows/7/size', 'PUT', { size: 'small' })]);
  ok(no.every((x) => x.status === 403), 'locked devices cannot shrink anything');

  await app.shutdown(); mock.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(process.exitCode ? 'FAILED' : 'ALL PASSED');
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error(e); process.exit(1); });
