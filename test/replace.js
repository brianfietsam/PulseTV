'use strict';
// Taking titles out of continue watching, and deleting or replacing a downloaded movie that turned out bad.
// Run: node test/replace.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startMock, FILE_SIZE } = require('./mock-xtream');
const { Progress } = require('../server/progress');
const PORT = 9097;
process.env.PRIMETV_TMDB_BASE = `http://127.0.0.1:${PORT}/tmdb/3`;
const { start } = require('../server');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ok = (c, m) => { if (!c) { console.error('FAIL:', m); process.exitCode = 1; } else console.log('ok  -', m); };

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ptv-replace-')), media = path.join(tmp, 'media'), dataDir = path.join(tmp, 'data');
  const mock = await startMock(PORT);
  mock.vod.push(
    { stream_id: 140, name: 'Copy Film (2020)', category_id: '10', container_extension: 'mp4', tmdb: '77', added: '10' },
    { stream_id: 950, name: '4K: Copy Film (2020)', category_id: '11', container_extension: 'mkv', tmdb: '77', added: '30' },
    { stream_id: 951, name: 'Copy Film (2020) HDCAM', category_id: '11', container_extension: 'mp4', tmdb: '77', added: '40' },
    { stream_id: 952, name: 'Copy Film (2020)', category_id: '11', container_extension: 'mp4', tmdb: '', added: '20' },
    { stream_id: 953, name: 'Copy Film (1985)', category_id: '11', container_extension: 'mp4', tmdb: '', added: '50' },
    { stream_id: 954, name: 'Copy Film (2020)', category_id: '11', container_extension: 'mp4', tmdb: '78', added: '60' });
  const streamer = mock.releases.find((x) => x.stream_id === 901);
  mock.vod.push(streamer);

  // A watchlist download, as an earlier version left it: the file is known to the watchlist, not to the queue.
  fs.mkdirSync(path.join(media, 'Movies'), { recursive: true }); fs.mkdirSync(dataDir, { recursive: true });
  const watched = path.join(media, 'Movies', 'Streamer.mp4');
  fs.writeFileSync(watched, 'old');
  fs.writeFileSync(path.join(dataDir, 'watchlist.json'), JSON.stringify([{ tmdbId: 503, title: 'Streamer', year: 2020, addedAt: 1, status: 'done', file: 'Streamer.mp4', vod: { streamId: '901', name: streamer.name, ext: 'mp4' } },
    { tmdbId: 9, title: 'Another Film', addedAt: 1, status: 'done', file: 'Streamer.mp4', vod: { streamId: '140', name: 'x', ext: 'mp4' } }]));

  const app = await start({ dataDir, port: 0 });
  const base = `http://127.0.0.1:${app.port}`;
  const raw = (u, method = 'GET', body) => fetch(base + u, { method, ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  const j = async (...a) => (await raw(...a)).json();
  await j('/api/settings', 'PUT', { source: { type: 'xtream', server: `http://127.0.0.1:${PORT}`, username: 'u', password: 'p' }, downloadDir: media });
  const M = (f) => path.join(media, 'Movies', f), size = (f) => (fs.existsSync(M(f)) ? fs.statSync(M(f)).size : -1);
  const settle = async () => { for (let i = 0; i < 80; i++) { const d = await j('/api/downloads'); if (!d.jobs.some((x) => ['queued', 'downloading'].includes(x.status))) return d; await sleep(100); } throw new Error('downloads did not settle'); };
  const until = async (fn) => { for (let i = 0; i < 80; i++) { if (await fn()) return true; await sleep(100); } return false; };
  const state = async (id) => (await j('/api/vod/movie/' + id)).download;

  // ---- continue watching ----
  const cont = async (kind) => ((await j('/api/vod/browse?kind=' + kind)).rows.find((r) => r.id === 'continue') || { items: [] }).items.map((i) => i.id).join();
  await j('/api/progress/m-100', 'PUT', { pos: 600, dur: 6000 });
  await j('/api/progress/m-102', 'PUT', { pos: 500, dur: 6000 });
  for (const e of ['501', '502']) await j('/api/progress/e-' + e, 'PUT', { pos: 60, dur: 1200, show: '7', label: 'x' });
  ok((await cont('movies')).split(',').sort().join() === '100,102' && await cont('series') === '7', 'started titles are in continue watching');
  ok((await j('/api/continue/movies/100', 'DELETE')).ok && await cont('movies') === '102', 'a movie is taken out, the others stay');
  ok((await j('/api/progress?keys=m-100'))['m-100'].pos === 600, 'its position is kept for its own page');
  ok((await j('/api/continue/series/7', 'DELETE')).ok && await cont('series') === '', 'a show is taken out with all its started episodes');
  await j('/api/progress/m-100', 'PUT', { pos: 700, dur: 6000 });
  ok((await cont('movies')).includes('100'), 'watching it again brings it back');
  ok((await raw('/api/continue/movies/x', 'DELETE')).status === 400 && (await raw('/api/continue/other/1', 'DELETE')).status === 400, 'bad titles are refused');

  // ---- copies ----
  const c = await j('/api/vod/movie/140/copies');
  ok(c.copies.map((x) => x.id).join() === '140,950,952,951' && c.copies[3].lowQuality, 'copies: this one first, other films of the name left out, cam copy last: ' + c.copies.map((x) => x.id));
  ok(JSON.stringify(c).indexOf('/u/p/') < 0 && (await raw('/api/vod/movie/140/quality')).status === 200, 'copies give no provider login away; quality answers even when the provider does not know it');
  ok((await raw('/api/vod/movie/140/replace', 'POST', { copy: '950' })).status === 404, 'nothing to replace before it is downloaded');

  // ---- replace ----
  await j('/api/downloads', 'POST', { type: 'movie', id: '140', kids: false });
  await settle();
  ok(size('Copy Film (2020).mp4') === 300000 && (await j('/api/downloads')).files.find((f) => f.name === 'Copy Film (2020).mp4').movie === '140', 'downloaded; the file list knows which movie it is');
  ok((await j('/api/vod/movie/140/copies')).copies[0].current, 'the copy you have is marked');
  ok((await raw('/api/vod/movie/140/replace', 'POST', { copy: '953' })).status === 400, 'another film is refused as a copy');
  await j('/api/progress/m-140', 'PUT', { pos: 400, dur: 6000 });
  await j('/api/vod/movie/140/replace', 'POST', { copy: '950' });
  await settle();
  ok(size('Copy Film (2020).mkv') === FILE_SIZE && size('Copy Film (2020).mp4') === -1, 'replaced by the 4K copy under the regular name, the old file is gone');
  const pr = await j('/api/progress?keys=m-140,m-950');
  ok(!pr['m-140'] && pr['m-950'].pos === 400, 'continue watching goes on with the new copy');
  ok((await state('140')).status === 'downloaded' || (await state('950')).status === 'downloaded', 'the new copy shows as downloaded');
  ok((await state('950')).files[0].name === 'Copy Film (2020).mkv', 'and is found by its own id');

  // The old file survives a new copy that never arrives.
  mock.hold = true;
  await j('/api/vod/movie/950/replace', 'POST', { copy: '140' });
  ok(await until(() => size('Copy Film (2020).mp4.part') > 0) && (await state('950')).status === 'downloading' && size('Copy Film (2020).mkv') === FILE_SIZE, 'the old file stays while the new one downloads');
  ok(/already downloading/.test((await j('/api/vod/movie/950/replace', 'POST', { copy: '952' })).error), 'a second replacement waits for the first');
  const job = (await j('/api/downloads')).jobs.find((x) => x.status === 'downloading');
  await j(`/api/downloads/${job.id}/cancel`, 'POST');
  mock.hold = false;
  await sleep(700);
  ok(size('Copy Film (2020).mkv') === FILE_SIZE && size('Copy Film (2020).mp4.part') === -1 && (await state('950')).status === 'downloaded', 'cancelled: the old file is still there');

  // The very same copy again: a damaged file is fetched from the start.
  fs.truncateSync(M('Copy Film (2020).mkv'), 1000); fs.writeFileSync(M('Copy Film (2020).mkv.part'), 'junk');
  await j('/api/vod/movie/950/replace', 'POST', { copy: '950' });
  await settle();
  ok(size('Copy Film (2020).mkv') === FILE_SIZE && fs.readFileSync(M('Copy Film (2020).mkv')).subarray(0, 4).toString('latin1') !== 'junk', 'the same copy can be fetched afresh');

  // ---- delete ----
  ok((await j('/api/vod/movie/950/download', 'DELETE')).deleted === 1 && size('Copy Film (2020).mkv') === -1 && !(await state('950')).status, 'deleted; it can be downloaded again');

  // ---- a movie that came through the watchlist ----
  ok((await state('901')).files[0].name === 'Streamer.mp4' && !(await state('140')).status, 'watchlist downloads are recognised, and not by a stream id of another film');
  await j('/api/vod/movie/901/replace', 'POST', { copy: '901' });
  await settle();
  const w = (await j('/api/watchlist')).items.find((i) => i.tmdbId === 503);
  ok(!fs.existsSync(watched) && w.status === 'done' && size(w.file) === FILE_SIZE, 'the watchlist follows the new file: ' + w.file);
  await j('/api/vod/movie/901/download', 'DELETE');
  ok(size(w.file) === -1 && !(await j('/api/watchlist')).items.some((i) => i.tmdbId === 503), 'deleting it also takes it off the watchlist, so nothing claims it is downloaded');

  // ---- parental controls ----
  await j('/api/parental', 'PUT', { enabled: true, newPin: '2468', level: 'adults' });
  const no = await Promise.all([raw('/api/vod/movie/140/copies'), raw('/api/vod/movie/140/replace', 'POST', { copy: '950' }), raw('/api/vod/movie/140/download', 'DELETE')]);
  ok(no.every((r) => r.status === 403), 'locked devices cannot delete or replace downloads');

  await app.shutdown(); mock.close();
  ok(new Progress(dataDir).data['m-102'].pos === 500, 'progress saved');
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(process.exitCode ? 'FAILED' : 'ALL PASSED');
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error(e); process.exit(1); });
