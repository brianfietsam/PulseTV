'use strict';
// The movies page on a catalogue like real providers send: adult categories bigger than the film library, alternate
// cuts, cam copies. Fast (no server, no ffmpeg). Run: node test/movies.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Vod } = require('../server/vod');
const { Curator } = require('../server/curate');
const { Browse } = require('../server/browse');
const { MovieDiscover } = require('../server/discover');

const ok = (c, m) => { if (!c) { console.error('FAIL:', m); process.exitCode = 1; } else console.log('ok  -', m); };
const DAY = 86400000;
const now = Date.now(), ymd = (t) => new Date(t).toISOString().slice(0, 10), year = new Date(now).getUTCFullYear();

(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptv-movies-'));
  const FILMS = [[1, 'Heat Wave', 5000], [2, 'Obsession', 4000], [3, 'Quiet Film', 3000], [4, 'Cam Film', 2000], [5, 'Later Film', 1000]];
  const tm = (id) => { const f = FILMS.find((x) => x[0] === +id); return f && { id: f[0], title: f[1], original_title: f[1], release_date: ymd(now - 30 * DAY), popularity: f[2] / 10, vote_count: f[2], vote_average: 7,
    original_language: 'en', production_countries: [{ iso_3166_1: 'US' }], poster_path: '/p.jpg', backdrop_path: '/b.jpg', revenue: f[2] * 1e5 }; };
  const calls = [];
  let down = false;
  const shaped = (id, soon) => ({ id, title: tm(id).title, originalTitle: '', year, poster: '', overview: '', popularity: 9, rating: 7, theatrical: now + (soon ? 20 : -20) * DAY, digital: null, digitalEstimate: null, certification: 'PG-13' });
  const tmdb = {
    configured: () => true, region: () => 'US',
    find: async (p, q) => { calls.push(p + (q && q.query ? '?' + q.query : '')); if (down) throw new Error('TMDB is down');
      if (p.startsWith('/search/')) { const f = FILMS.find((x) => x[1] === q.query); return { results: f ? [tm(f[0])] : [] }; } return tm(p.split('/').pop()) || null; },
    _get: async () => ({ total_pages: 1, results: FILMS.map((f) => tm(f[0])) }),
    list: async (k) => (k === 'theaters' ? [shaped(4)] : k === 'upcoming' ? [shaped(5, true)] : []),
  };
  const streams = [
    { stream_id: 10, name: 'Heat Wave', category_id: '1', tmdb: '1', added: 100 }, { stream_id: 11, name: 'Heat Wave', category_id: '2', tmdb: '1', added: 900 },
    { stream_id: 13, name: 'Quiet Film', category_id: '1', tmdb: '3', added: 300 }, { stream_id: 14, name: 'Cam Film HDCAM', category_id: '1', tmdb: '4', added: 400 },
    { stream_id: 20, name: 'Obsession', category_id: '9', added: 950 },   // adult video sharing a film's name; the film is not on the provider
    ...Array.from({ length: 500 }, (_, i) => ({ stream_id: 1000 + i, name: 'Video ' + i, category_id: '9', added: 1000 + i })),
  ];
  const conf = { source: { type: 'xtream', server: 'x', username: 'u' } };
  const cfg = { get: () => conf, update: (p) => Object.assign(conf, p) };
  const sources = { _sig: () => 'sig', _json: async (a) => (a === 'get_vod_categories' ? [['1', 'Action'], ['2', 'Alt Cuts'], ['9', '18+ | Videos']].map(([category_id, category_name]) => ({ category_id, category_name })) : streams) };
  const make = () => { const v = new Vod({ cfg, sources, tmdb, dataDir }); v.curator = new Curator({ cfg, meta: v.meta }); return v; };
  const vod = make();
  const settle = async (v) => { for (let i = 0; i < 200 && v.meta.pending(); i++) await new Promise((r) => setTimeout(r, 10)); };

  await vod.query({ kind: 'movies', sort: 'boxoffice' });
  await settle(vod);
  const all = await vod.query({ kind: 'movies', sort: 'added' });
  await settle(vod);
  ok(all.checking === 0 && calls.length < 20 && !calls.some((c) => /Video/.test(c)), `adult categories are never looked up on TMDB (${calls.length} lookups)`);
  ok(!all.items.some((i) => /18\+/.test(i.cat)), 'browse all leaves adult categories out');
  ok(all.items.filter((i) => i.name === 'Heat Wave').length === 1 && all.items.find((i) => i.name === 'Heat Wave').cat === 'Action', 'a movie with an alternate cut is listed once, as the regular copy');
  const s = await vod.query({ kind: 'movies', q: 'obsession' });
  ok(s.total === 0 && s.filtered === 1, 'search counts an adult match as left out instead of listing it');
  ok((await vod.query({ kind: 'movies', q: 'heat wave' })).total === 2, 'search lists every copy');
  const picked = await vod.query({ kind: 'movies', cat: '18+ | Videos', limit: 10 });
  ok(picked.total === 501 && picked.checking === 0, 'an adult category opens when it is picked');
  ok(!(await vod.library()).items.some((i) => i.streamId === '20'), 'a monitored movie is never matched to an adult video of the same name');

  const home = await new Browse({ tmdb, vod, progress: { data: {} } }).home('movies');
  const cards = home.rows.flatMap((r) => r.items);
  ok(cards.length && !cards.some((c) => c.id === '20' || +c.id >= 1000) && cards.filter((c) => c.name === 'Heat Wave').every((c) => c.id === '10'), 'home: no adult videos, regular copies');
  // Every category hidden: only what was started is left, and the page says why.
  vod.setHidden('movies', ['Action', 'Alt Cuts']);
  const bare = await new Browse({ tmdb, vod, progress: { data: { 'm-10': { pos: 25, dur: 91, at: 1 } } } }).home('movies');
  ok(bare.rows.length === 1 && bare.rows[0].id === 'continue' && bare.hiddenCats.hidden === 2 && bare.hiddenCats.of === 2, 'home: says that hidden categories leave it empty');
  vod.setHidden('movies', []);
  ok(!home.hiddenCats, 'home: no hidden-category note when there is something to show');

  const disc = new MovieDiscover({ tmdb, vod, dataDir, watchlist: { get: (id) => (id === 5 ? { status: 'waiting' } : null) } });
  const names = (r) => r.items.map((i) => i.name).join();
  const d = await disc.list({});
  ok(names(d) === 'Heat Wave,Quiet Film' && d.kind === 'movies', 'discover lists the hot movies the provider has');
  const th = await disc.list({ filter: 'theaters' });
  ok(names(th) === 'Cam Film' && th.items[0].provider === null, 'in theaters lists a movie the provider only has as a cam copy as not there yet');
  const soon = await disc.list({ filter: 'soon' });
  ok(names(soon) === 'Later Film' && soon.items[0].watch === 'waiting' && d.counts.soon === 1, 'coming soon shows the monitored state');
  conf.parental = { enabled: true, level: 'little', blockUnrated: true };
  ok((await disc.list({ filter: 'theaters', locked: true })).items.length === 0 && (await disc.list({ locked: true })).items.length === 0
    && (await vod.query({ kind: 'movies', cat: '18+ | Videos', locked: true })).total === 0, 'parental controls apply to discover and adult categories');
  conf.parental = undefined;

  // Facts a month old are still shown while they are refreshed, even when TMDB is down.
  for (const r of [...Object.values(vod.meta.ids), ...Object.values(vod.meta.info)]) r.at -= 40 * DAY;
  down = true; calls.length = 0;
  const old = await vod.query({ kind: 'movies', sort: 'added' });
  await settle(vod);
  ok(old.checking <= 1 && old.items.length === all.items.length && calls.length > 0, 'month-old facts keep the page filled while they refresh');
  ok((await vod.query({ kind: 'movies', sort: 'added' })).items.length === all.items.length, 'a failed refresh keeps the old facts');

  vod.meta.shutdown();
  const again = make();
  ok(Object.keys(again.meta.info).length === Object.keys(vod.meta.info).length, 'facts are saved on shutdown');
  process.exit();
})().catch((e) => { console.error(e); process.exit(1); });
