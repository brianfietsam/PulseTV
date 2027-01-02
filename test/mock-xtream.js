'use strict';
// Minimal fake Xtream Codes server for testing: `npm run mock` (port 9099, user "u", pass "p").
const http = require('http');
const { spawn } = require('child_process');

// Rich mode (npm run mock): 14 channels in 4 categories with varied-length programmes, for visual checks.
const RICH_CATS = [['1', 'Sports'], ['2', 'News'], ['3', 'Movies'], ['4', 'Kids']];
const RICH_CHANNELS = [
  ['Arena Sports 1', '1'], ['Arena Sports 2', '1'], ['Motor Racing HD', '1'], ['Golf Channel', '1'],
  ['World News 24', '2'], ['Daily Headlines', '2'], ['Business Report', '2'],
  ['Cinema Classics', '3'], ['Action Movies HD', '3'], ['Late Night Cinema', '3'], ['Indie Film', '3'],
  ['Toon Parade', '4'], ['Little Explorers', '4'], ['Storytime TV', '4'],
];
// [name, category, rating(0-5), tmdb id]  - "Small Drama" has no tmdb id so it is found by title search
const MOVIES = [['Big Blockbuster (2003)', '10', 4, '603'], ['Small Drama (2010)', '11', 5, ''], ['Unknown Gem', '11', 3, '999']];
const TITLES =['Morning Report', 'The Big Match', 'Grand Prix Live', 'Highlights Show', 'Evening News', 'Market Watch', 'The Long Goodbye', 'Night Heist', 'Space Pups', 'Bedtime Stories', 'Weather and Traffic', 'Documentary: Deep Blue', 'Studio Sessions', 'Cooking With Fire', 'Late Edition', 'Coastal Walks', 'Championship Replay', 'Kids Quiz', 'Detective Mara', 'The Last Lighthouse'];
const LENGTHS = [30, 60, 90, 120, 45, 25, 60, 30];


const DAY = 86400000;
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);
const FILE_SIZE = 3 * 1024 * 1024;
const fileByte = (i) => (i * 31 + 7) & 255;   // deterministic movie bytes so the test can verify the download

// Fake TMDB catalogue: one upcoming theatrical release, one in theaters (streaming soon), one already streaming,
// plus a smaller US studio's movie and a foreign one that the release filter leaves out.
function tmdbMovies() {
  const now = Date.now();
  return [
    { id: 501, title: 'Future Film', theatrical: now + 20 * DAY, digital: null, popularity: 80 },
    { id: 502, title: 'Now Showing', theatrical: now - 10 * DAY, digital: now + 25 * DAY, popularity: 60 },
    { id: 503, title: 'Streamer', theatrical: now - 60 * DAY, digital: now - 5 * DAY, popularity: 40 },
    { id: 506, title: 'Corp Sword', theatrical: now + 36 * DAY, digital: null, popularity: 30, studios: ['87Eleven', 'Lionsgate'] },
    { id: 505, title: 'Kino', theatrical: now + 40 * DAY, digital: null, popularity: 20, studios: ['Petit Films'], cc: 'FR', lang: 'fr' },
  ].map((m) => ({ ...m, release_date: ymd(m.theatrical), year: new Date(m.theatrical).getUTCFullYear() }));
}

// What TMDB adds for a movie's info panel (with append_to_response=credits,videos).
const DETAILS = { runtime: 136, genres: [{ name: 'Action' }], credits: { cast: [{ name: 'Star One' }], crew: [{ job: 'Director', name: 'Dee Rector' }] },
  videos: { results: [{ site: 'YouTube', type: 'Trailer', key: 'abc123XYZ00' }] } };

function tmdb(u, req, res) {
  const key = u.searchParams.get('api_key') || (req.headers.authorization || '').replace(/^Bearer /, '');
  res.setHeader('Content-Type', 'application/json');
  if (key !== 'tmdbkey') { res.statusCode = 401; return res.end('{"status_message":"Invalid API key"}'); }
  const all = tmdbMovies();
  const brief = (m) => ({ id: m.id, title: m.title, original_title: m.title, release_date: m.release_date, popularity: m.popularity, poster_path: '/p' + m.id + '.jpg', overview: 'About ' + m.title, vote_count: 100, vote_average: 7.1 });
  const p = u.pathname.replace(/^\/tmdb\/3/, '');
  if (p === '/discover/movie') {
    const type = u.searchParams.get('with_release_type');
    const gte = Date.parse(u.searchParams.get('release_date.gte')), lte = Date.parse(u.searchParams.get('release_date.lte')) + DAY;
    const hit = all.filter((m) => { const d = type === '4' ? m.digital : m.theatrical; return d && d >= gte && d <= lte; });
    return res.end(JSON.stringify({ page: 1, total_pages: 1, results: hit.map(brief) }));
  }
  if (p === '/search/movie') {
    const q = (u.searchParams.get('query') || '').toLowerCase();
    return res.end(JSON.stringify({ page: 1, total_pages: 1, results: all.filter((m) => m.title.toLowerCase().includes(q)).map(brief) }));
  }
  const facts = (mv) => ({ original_language: mv.lang || 'en', origin_country: [mv.cc || 'US'], production_companies: (mv.studios || ['Universal Pictures']).map((name) => ({ name })), budget: 0 });
  const releaseDates = (mv) => {
    const rd = [{ type: 3, release_date: new Date(mv.theatrical).toISOString(), certification: 'PG-13' }];
    if (mv.digital) rd.push({ type: 4, release_date: new Date(mv.digital).toISOString(), certification: '' });
    return { results: [{ iso_3166_1: 'GB', release_dates: [{ type: 3, release_date: '2001-01-01T00:00:00.000Z' }] }, { iso_3166_1: 'US', release_dates: rd }] };
  }
  // Only reachable by id, so the lists above keep their counts: a G-rated family cartoon.
  if (p === '/movie/504' || p === '/movie/504/release_dates') {
    const us = [{ iso_3166_1: 'US', release_dates: [{ type: 3, release_date: '2020-06-01T00:00:00.000Z', certification: 'G' }] }];
    return res.end(JSON.stringify(p.endsWith('dates') ? { id: 504, results: us } : { ...brief({ id: 504, title: 'Cartoon Time', release_date: '2020-06-01', popularity: 5 }), ...DETAILS,
      genres: [{ id: 16, name: 'Animation' }, { id: 10751, name: 'Family' }], release_dates: { results: us } }));
  }
  // TV discovery: "Space Show" is on the provider (matched by title + year), "Other Show" is not.
  const now = Date.now();
  const tv = [{ id: 701, name: 'Space Show', original_name: 'Space Show', first_air_date: '2021-03-01', popularity: 300, vote_count: 50, vote_average: 8.2, poster_path: '/s.jpg', overview: 'Space, on TV.' },
    { id: 702, name: 'Other Show', original_name: 'Other Show', first_air_date: ymd(now - 20 * DAY), popularity: 500, vote_count: 50, vote_average: 7 }];
  const page = (results) => res.end(JSON.stringify({ page: 1, total_pages: 1, results }));
  if (p === '/trending/tv/week' || p === '/tv/popular') return page(tv);
  if (p === '/tv/on_the_air') return page([tv[0]]);
  if (p === '/discover/tv') return page(u.searchParams.get('first_air_date.gte') ? [tv[1]] : [tv[0]]);
  if (p === '/tv/701') {
    return res.end(JSON.stringify({ ...tv[0], status: 'Returning Series', number_of_seasons: 2, networks: [{ name: 'Orbit TV' }], genres: [{ name: 'Sci-Fi' }],
      last_episode_to_air: { season_number: 2, episode_number: 1, name: 'Return', air_date: ymd(now - 3 * DAY) },
      next_episode_to_air: { season_number: 2, episode_number: 2, name: 'Drift', air_date: ymd(now + 4 * DAY) } }));
  }
  const m = /^\/movie\/(\d+)$/.exec(p);
  if (m) {
    const mv = all.find((x) => x.id === +m[1]);
    if (!mv) { res.statusCode = 404; return res.end('{}'); }
    return res.end(JSON.stringify({ ...brief(mv), ...facts(mv), release_dates: releaseDates(mv), ...DETAILS }));
  }
  res.statusCode = 404; res.end('{}');
}

function startMock(port = 9099, ffmpeg = 'ffmpeg', { rich = false } = {}) {
  const library = MOVIES.map((m, i) => ({ stream_id: 100 + i, name: m[0], category_id: m[1], stream_icon: 'http://127.0.0.1:9098/p.svg', rating_5based: m[2], added: String(1700000000 + i), container_extension: 'mp4', tmdb: m[3] }));
  // Copies of the fake TMDB movies, for the release-list and watchlist tests.
  const releases = [
    { stream_id: 900, name: 'EN - Streamer (YEAR) 4K', container_extension: 'mp4' },
    { stream_id: 901, name: 'EN - Streamer (YEAR)', container_extension: 'mp4' },
    { stream_id: 902, name: 'EN - Now Showing (YEAR) HDCAM', container_extension: 'mp4' },
    { stream_id: 904, name: 'EN - Streamer (1999)', container_extension: 'mp4' },
  ];
  const yearOf = Object.fromEntries(tmdbMovies().map((m) => [m.title, m.year]));
  releases.forEach((v) => { v.name = v.name.replace('YEAR', yearOf[v.name.includes('Streamer') ? 'Streamer' : 'Now Showing']); });
  // Provider movie library; tests swap or push entries to simulate movies arriving.
  const vod = rich ? [...library, ...releases] : [...library];
  const drops = new Set([903]);   // first download of these is cut off mid-way to exercise resume
  const hits = [], ranges = [];
  const archived = (id) => (rich ? RICH_CHANNELS[+id - 1] && RICH_CHANNELS[+id - 1][1] === '1' : id === '1');
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname.startsWith('/tmdb/3/')) return tmdb(u, req, res);
    const mv = /^\/movie\/u\/p\/(\d+)\.(\w+)$/.exec(u.pathname);
    if (mv && +mv[1] >= 900) {      // release copies: big, deterministic files; ids below 900 are served further down
      const id = +mv[1];
      hits.push({ id, range: req.headers.range || null });
      if (!vod.some((v) => v.stream_id === id)) { res.statusCode = 404; return res.end(); }
      let start = 0;
      const r = /^bytes=(\d+)-$/.exec(req.headers.range || '');
      if (r) start = +r[1];
      if (start >= FILE_SIZE) { res.writeHead(416, { 'Content-Range': `bytes */${FILE_SIZE}` }); return res.end(); }
      const headers = { 'Content-Type': 'video/mp4', 'Content-Length': FILE_SIZE - start, 'Accept-Ranges': 'bytes' };
      if (r) headers['Content-Range'] = `bytes ${start}-${FILE_SIZE - 1}/${FILE_SIZE}`;
      res.writeHead(r ? 206 : 200, headers);
      const buf = Buffer.alloc(FILE_SIZE - start);
      for (let i = 0; i < buf.length; i++) buf[i] = fileByte(start + i);
      if (drops.has(id)) { drops.delete(id); res.write(buf.subarray(0, 1024 * 1024)); setTimeout(() => res.destroy(), 50); return; }
      return res.end(buf);
    }
    if (u.pathname === '/player_api.php') {
      if (u.searchParams.get('username') !== 'u' || u.searchParams.get('password') !== 'p') return res.end('{"user_info":{"auth":0}}');
      const a = u.searchParams.get('action');
      res.setHeader('Content-Type', 'application/json');
      if (rich && a === 'get_live_categories') return res.end(JSON.stringify(RICH_CATS.map(([id, n]) => ({ category_id: id, category_name: n }))));
      if (rich && a === 'get_live_streams') return res.end(JSON.stringify(RICH_CHANNELS.map(([n, c], i) => ({ stream_id: i + 1, name: n, category_id: c, stream_icon: '', epg_channel_id: 'ch.' + (i + 1),
        ...(c === '1' ? { tv_archive: 1, tv_archive_duration: '2' } : {}) }))));   // sports channels keep 2 days of catch-up
      if (a === 'get_live_categories') return res.end(JSON.stringify([{ category_id: '1', category_name: 'Test' }, { category_id: '2', category_name: 'Other' }]));
      if (!a) return res.end(JSON.stringify({ user_info: { auth: 1, status: 'Active', active_cons: String(srv.busy ? 2 : 0), max_connections: '2' }, server_info: { timezone: srv.tz } }));
      if (a === 'get_live_streams') return res.end(JSON.stringify([
        { stream_id: 1, name: 'Test Pattern HD', category_id: '1', stream_icon: '', epg_channel_id: 'Test.One', tv_archive: 1, tv_archive_duration: '2' },
        { stream_id: 2, name: 'Second Channel', category_id: '2', stream_icon: '', epg_channel_id: '' }]));
      if (a === 'get_short_epg') return res.end(JSON.stringify({ epg_listings: [{ title: Buffer.from('Test Show').toString('base64'), description: Buffer.from('Fake EPG').toString('base64'), start_timestamp: String(Date.now() / 1000 - 600 | 0), stop_timestamp: String(Date.now() / 1000 + 1200 | 0) }] }));
      if (a === 'get_simple_data_table') {   // the provider's catch-up list: 30-minute slots, the last 3 hours, archived
        const slot = Math.floor(Date.now() / 1800000) * 1800000;
        const listings = [];
        for (let k = 6; k >= 0; k--) {
          const st = slot - k * 1800000;
          listings.push({ title: Buffer.from(k ? `Archived ${k}` : 'On Now').toString('base64'), description: Buffer.from('From the archive').toString('base64'),
            start_timestamp: String(st / 1000), stop_timestamp: String(st / 1000 + 1800), has_archive: k ? 1 : 0, now_playing: k ? 0 : 1 });
        }
        return res.end(JSON.stringify({ epg_listings: archived(u.searchParams.get('stream_id')) ? listings : [] }));
      }
      if (a === 'get_vod_categories') return res.end(JSON.stringify([{ category_id: '10', category_name: 'Action' }, { category_id: '11', category_name: 'Drama' }]));
      if (a === 'get_vod_streams') return res.end(JSON.stringify(vod));
      if (a === 'get_vod_info') return res.end(JSON.stringify({ info: { plot: 'The provider plot.', cast: 'Provider Cast', genre: 'Drama', duration_secs: 5400, movie_image: '', ...(u.searchParams.get('vod_id') === '950' ? { video: { width: 3840, height: 1600 }, bitrate: 18400 } : {}) } }));
      if (a === 'get_series_categories') return res.end(JSON.stringify([{ category_id: '20', category_name: 'Sci-Fi' }]));
      if (a === 'get_series') return res.end(JSON.stringify([{ series_id: 7, name: 'Space Show (2021)', category_id: '20', cover: '', rating_5based: 4, last_modified: '1700000000' }]));
      if (a === 'get_series_info') return res.end(JSON.stringify(u.searchParams.get('series_id') === '7' ? { info: { name: 'Space Show', plot: 'Space.' }, episodes: srv.episodes } : { seasons: [], info: [], episodes: [] }));
      return res.end('{}');
    }
    if (u.pathname.startsWith('/movie/u/p/') || u.pathname.startsWith('/series/u/p/')) {
      if (srv.video) { res.writeHead(200, { 'Content-Length': srv.video.length }); return void setTimeout(() => res.end(srv.video), srv.slow || 0); }   // a real file to shrink
      if (u.pathname.endsWith('.mkv')) {            // a real (short) Matroska file so the HLS conversion path can be tested
        res.writeHead(200, { 'Content-Type': 'video/x-matroska' });
        const p = spawn(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=25:duration=3', '-f', 'lavfi', '-i', 'sine=duration=3', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'ac3', '-f', 'matroska', 'pipe:1'], { windowsHide: true });
        p.stdout.pipe(res); res.on('close', () => p.kill());
        return;
      }
      const body = Buffer.alloc(300000, 7);            // 300 KB fake video; honours Range so resume works
      if (srv.hold) { res.writeHead(200, { 'Content-Length': body.length }); return void res.write(body.subarray(0, 100000)); }   // stall half way
      ranges.push(req.headers.range || null);
      const m = /bytes=(\d+)-/.exec(req.headers.range || '');
      if (m) { res.writeHead(206, { 'Content-Length': body.length - +m[1], 'Content-Range': `bytes ${m[1]}-${body.length - 1}/${body.length}` }); return res.end(body.subarray(+m[1])); }
      res.writeHead(200, { 'Content-Length': body.length, 'Content-Type': 'video/mp4' });
      return res.end(body);
    }
    // TMDB facts for the region / mainstream / parental filters: Big Blockbuster is a well-known US PG-13 film,
    // Small Drama a little-known US R-rated one, Space Show a well-known US TV-PG series.
    const usRating = (cert) => ({ release_dates: { results: [{ iso_3166_1: 'GB', release_dates: [{ type: 3, certification: '12A' }] }, { iso_3166_1: 'US', release_dates: [{ type: 3, certification: cert }] }] } });
    if (u.pathname === '/tmdb/movie/603') return res.end(JSON.stringify({ id: 603, title: 'Big Blockbuster', overview: 'A very big film.', revenue: 463000000, vote_count: 12000, original_language: 'en', production_countries: [{ iso_3166_1: 'US' }], ...usRating('PG-13'), ...DETAILS }));
    if (u.pathname === '/tmdb/movie/604') return res.end(JSON.stringify({ id: 604, revenue: 12000000, vote_count: 150, original_language: 'en', production_countries: [{ iso_3166_1: 'US' }], ...usRating('R') }));
    if (u.pathname === '/tmdb/movie/605') return res.end(JSON.stringify({ id: 605, title: 'Not On Provider', release_date: '2020-01-01', overview: 'Elsewhere for now.', vote_count: 5000, vote_average: 7, original_language: 'en', production_countries: [{ iso_3166_1: 'US' }], ...usRating('PG-13'), ...DETAILS }));
    if (u.pathname === '/tmdb/search/movie') return res.end(JSON.stringify({ results: [{ id: 604 }] }));
    if (u.pathname === '/tmdb/search/tv') return res.end(JSON.stringify({ results: [{ id: 701 }] }));
    if (u.pathname === '/tmdb/tv/701') return res.end(JSON.stringify({ ...(/season\/2\b/.test(u.searchParams.get('append_to_response') || '') ? { 'season/2': { episodes: [{ episode_number: 1, air_date: '2022-02-08' }] } } : {}), id: 701, name: 'Space Show', vote_count: 900, original_language: 'en', origin_country: ['US'], content_ratings: { results: [{ iso_3166_1: 'US', rating: 'TV-PG' }] } }));
    const MV = [{ id: 603, title: 'Big Blockbuster', release_date: '2003-05-01', original_language: 'en', poster_path: '/bb.jpg', backdrop_path: '/bbw.jpg', overview: 'A very big film.', vote_count: 12000, vote_average: 7.5 },
      { id: 604, title: 'Small Drama', release_date: '2010-02-01', original_language: 'en', poster_path: '/sd.jpg', vote_count: 150, vote_average: 8 },
      { id: 605, title: 'Not On Provider', release_date: '2020-01-01', original_language: 'en', vote_count: 5000, vote_average: 7 }];
    const TV = [{ id: 701, name: 'Space Show', first_air_date: '2021-03-01', original_language: 'en', origin_country: ['US'], poster_path: '/ss.jpg', backdrop_path: '/ssw.jpg', vote_count: 900, vote_average: 8.2 }];
    if (/^\/tmdb\/(trending\/movie\/week|movie\/(popular|top_rated)|discover\/movie)$/.test(u.pathname)) return res.end(JSON.stringify({ page: 1, total_pages: 1, results: MV }));
    if (/^\/tmdb\/(trending\/tv\/week|tv\/(popular|top_rated|on_the_air)|discover\/tv)$/.test(u.pathname)) return res.end(JSON.stringify({ page: 1, total_pages: 1, results: TV }));
    if (u.pathname.startsWith('/tmdb/')) { res.statusCode = 404; return res.end('{}'); }
    if (u.pathname === '/xmltv.php') {
      // 30-minute programmes, from 6h ago to 44h ahead, timestamps written with a +0100 offset
      const pad = (n) => String(n).padStart(2, '0');
      const fmt = (ms) => { const d = new Date(ms + 3600000); return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())} +0100`; };
      if (rich) {
        let y = '<?xml version="1.0"?>\n<tv>\n';
        const start0 = Math.floor(Date.now() / 1800000) * 1800000 - 3 * 3600000;
        RICH_CHANNELS.forEach((c, ci) => {
          let t = start0 - (ci % 4) * 20 * 60000, k = ci;
          while (t < start0 + 80 * 3600000) {
            const len = LENGTHS[k % LENGTHS.length] * 60000;
            const title = TITLES[(k * 7 + ci) % TITLES.length];
            y += `<programme start="${fmt(t)}" stop="${fmt(t + len)}" channel="ch.${ci + 1}"><title>${title}</title><desc>A fine episode of ${title}. Synthetic demo programme.</desc></programme>\n`;
            t += len; k++;
          }
        });
        res.setHeader('Content-Type', 'application/xml');
        return res.end(y + '</tv>');
      }
      const base = Math.floor(Date.now() / 1800000) * 1800000 - 12 * 1800000;   // from 6h ago: catch-up channels keep the past
      let x = '<?xml version="1.0"?>\n<tv><channel id="test.one"><display-name>One</display-name></channel>\n';
      for (let i = 0; i < 100; i++) {
        const s = base + i * 1800000;
        x += `<programme start="${fmt(s)}" stop="${fmt(s + 1800000)}" channel="test.one"><title lang="en">Show ${i} &amp; Friends</title><desc>Episode &#35;${i}</desc></programme>\n`;
        x += `<programme start="${fmt(s)}" stop="${fmt(s + 1800000)}" channel="not.ours"><title>Ignored</title></programme>\n`;
      }
      res.setHeader('Content-Type', 'application/xml');
      return res.end(x + '</tv>');
    }
    // Catch-up: /timeshift/u/p/<minutes>/<YYYY-MM-DD:HH-MM>/<id>.ts, a short clip (not real time). The tests read
    // srv.timeshift to check what was asked for; srv.archiveSeconds caps how much the "archive" holds per request.
    const ts = /^\/timeshift\/u\/p\/(\d+)\/(\d{4}-\d\d-\d\d:\d\d-\d\d)\/(\d+)\.ts$/.exec(u.pathname);
    if (ts) {
      srv.timeshift.push({ minutes: +ts[1], start: ts[2], id: ts[3] });
      if (!archived(ts[3])) { res.statusCode = 404; return res.end(); }
      res.writeHead(200, { 'Content-Type': 'video/mp2t' });
      if (srv.busy) return res.end();   // at the connection limit: an empty answer, as real providers do
      const secs = Math.min(+ts[1] * 60, srv.archiveSeconds);
      const p = spawn(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `testsrc2=size=640x360:rate=25:duration=${secs}`, '-f', 'lavfi', '-i', `sine=frequency=660:duration=${secs}`,
        '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '50', '-c:a', 'aac', '-f', 'mpegts', 'pipe:1'], { windowsHide: true });
      p.stdout.pipe(res);
      res.on('close', () => p.kill());
      return;
    }
    if (u.pathname.startsWith('/live/u/p/')) {
      res.writeHead(200, { 'Content-Type': 'video/mp2t' });
      // 1280x720 25fps test pattern + tone, realtime, as MPEG-TS
      const p = spawn(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-re',
        '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '50', '-c:a', 'aac', '-f', 'mpegts', 'pipe:1'], { windowsHide: true });
      p.stdout.pipe(res);
      res.on('close', () => p.kill());
      return;
    }
    res.statusCode = 404; res.end();
  });
  srv.episodes = {        // mutable: tests add episodes and seasons to see monitored shows pick them up
    1: [{ id: '501', episode_num: 1, title: 'Pilot', season: 1, container_extension: 'mp4', info: { duration: '00:00:02', air_date: '2021-01-05' } }, { id: '502', episode_num: 2, title: 'Orbit', season: 1, container_extension: 'mp4', info: { air_date: '2021-01-12' } }],
    2: [{ id: '601', episode_num: 1, title: 'Return', season: 2, container_extension: 'mkv' }] };
  srv.vod = vod; srv.releases = releases; srv.hits = hits; srv.ranges = ranges;
  srv.tz = 'America/New_York'; srv.timeshift = []; srv.archiveSeconds = 8;
  return new Promise((r) => srv.listen(port, '127.0.0.1', () => r(srv)));
}

if (require.main === module) {
  const { findFfmpeg } = require('../server/ffmpeg');
  const ff = findFfmpeg('');
  startMock(9099, ff && ff.path, { rich: true }).then(() => console.log('Mock Xtream on http://127.0.0.1:9099 (u/p)'));
}
module.exports = { startMock, FILE_SIZE, fileByte };
