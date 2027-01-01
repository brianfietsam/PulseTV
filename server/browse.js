'use strict';
// The Netflix-style home of the movies and tv shows pages: a featured title and rows of posters
// (continue watching, trending, popular, new, top rated, genres), built from TMDB's lists and limited to titles
// the provider carries, then passed through the region, mainstream and parental filters (server/curate.js).
const { parseVodName, norm, bestCopy, onePerMovie } = require('./vod');
const { minVotes } = require('./curate');

const DAY = 86400000;
const LIST_TTL = 6 * 3600 * 1000;
const ROW_MAX = 30;
const MAX_DETAILS = 600;        // TMDB detail lookups (cached for a month) per home page build
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);
const img = (p, size = 'w342') => (p ? `https://image.tmdb.org/t/p/${size}${p}` : '');
const yearOf = (d) => +String(d || '').slice(0, 4) || 0;
const push = (m, k, v) => { const a = m.get(k); if (a) a.push(v); else m.set(k, [v]); };

const MOVIE_GENRES = [[28, 'Action'], [35, 'Comedy'], [53, 'Thrillers'], [18, 'Dramas'], [878, 'Sci-fi'], [12, 'Adventure'], [10751, 'Family'],
  [16, 'Animation'], [27, 'Horror'], [80, 'Crime'], [10749, 'Romance'], [99, 'Documentaries']];
const TV_GENRES = [[18, 'Dramas'], [35, 'Comedies'], [80, 'Crime'], [10759, 'Action & adventure'], [10765, 'Sci-fi & fantasy'], [9648, 'Mysteries'],
  [10764, 'Reality'], [16, 'Animation'], [10762, 'Kids'], [10751, 'Family'], [99, 'Docuseries']];

class Browse {
  constructor({ tmdb, vod, progress }) {
    this.tmdb = tmdb; this.vod = vod; this.progress = progress;
    this.lists = new Map(); this.loading = new Map();
    this.idx = { movies: null, series: null };
  }

  invalidate() { this.lists.clear(); this.idx = { movies: null, series: null }; }

  // Row definitions: [id, title, path, params, pages, ranked]
  _defs(kind) {
    const C = this.vod.curator, now = Date.now();
    const region = C.region();
    const votes = Math.max(100, minVotes(C.mainstream(), kind));
    const local = region === 'all' ? {} : region === 'english' ? { with_original_language: 'en' } : { with_original_language: 'en', with_origin_country: 'US' };
    if (kind === 'movies') {
      return [
        ['trending', 'Top 10 movies this week', '/trending/movie/week', {}, 3, true],
        ['popular', 'Popular movies', '/movie/popular', { region: 'US' }, 3, false],
        ['new', 'New releases', '/discover/movie', { sort_by: 'popularity.desc', 'primary_release_date.gte': ymd(now - 365 * DAY), 'primary_release_date.lte': ymd(now), 'vote_count.gte': '50', ...local }, 3, false],
        ['top', 'Critically acclaimed', '/movie/top_rated', { region: 'US' }, 3, false],
        ...MOVIE_GENRES.map(([g, name]) => ['g' + g, name, '/discover/movie', { with_genres: String(g), sort_by: 'popularity.desc', 'vote_count.gte': String(votes), ...local }, 2, false]),
      ];
    }
    return [
      ['trending', 'Top 10 shows this week', '/trending/tv/week', {}, 3, true],
      ['popular', 'Popular shows', '/tv/popular', {}, 3, false],
      ['airing', 'New episodes this week', '/tv/on_the_air', {}, 3, false],
      ['top', 'Critically acclaimed', '/tv/top_rated', {}, 3, false],
      ...TV_GENRES.map(([g, name]) => ['g' + g, name, '/discover/tv', { with_genres: String(g), sort_by: 'popularity.desc', 'vote_count.gte': String(Math.round(votes / 2)), ...local }, 2, false]),
    ];
  }

  async _list([id, , p, params, pages]) {
    const k = p + JSON.stringify(params);
    const hit = this.lists.get(k);
    if (hit && Date.now() - hit.at < LIST_TTL) return hit.items;
    if (!this.loading.has(k)) {
      this.loading.set(k, (async () => {
        const out = [];
        for (let page = 1; page <= pages; page++) {
          const j = await this.tmdb._get(p, { include_adult: 'false', ...params, page: String(page) });
          out.push(...(j.results || []));
          if (page >= (j.total_pages || 1)) break;
        }
        this.lists.set(k, { at: Date.now(), items: out });
        return out;
      })().finally(() => this.loading.delete(k)));
    }
    return this.loading.get(k).catch((e) => { if (id === 'trending') throw e; return []; });   // one row failing never blanks the page
  }

  // Provider titles by TMDB id and by every normalised spelling of the title (hidden categories left out).
  async _index(kind) {
    const d = await this.vod.ensure(kind);
    const hidden = this.vod.hidden(kind);
    const sig = d.at + '|' + [...hidden].join('\u0001');
    const cur = this.idx[kind];
    if (cur && cur.sig === sig) return cur;
    const byTmdb = new Map(), byTitle = new Map();
    for (const it of d.items) {
      if (hidden.has(it.cat) || this.vod.curator.isAdult(it)) continue;
      const p = parseVodName(it.name);
      if (p.lowQuality) continue;
      if (it.tmdb) push(byTmdb, String(it.tmdb), it);
      for (const t of new Set([...p.titles, norm(it.title)])) if (t) push(byTitle, t, it);
    }
    return (this.idx[kind] = { sig, byTmdb, byTitle, items: d.items, byId: d.byId });
  }

  // The provider copy of a TMDB title: TMDB id first, then title + year; of several copies, see bestCopy.
  _match(kind, t, idx) {
    let c = idx.byTmdb.get(String(t.id)) || [];
    if (!c.length) {
      const y = yearOf(t.release_date || t.first_air_date);
      for (const s of new Set([norm(t.title || t.name), norm(t.original_title || t.original_name)].filter(Boolean))) {
        for (const it of idx.byTitle.get(s) || []) if (!y || !it.year || Math.abs(it.year - y) <= 1) c.push(it);
      }
    }
    return bestCopy(c);
  }

  // t: TMDB list entry when the row came from TMDB; otherwise TMDB facts (posters) are used when known.
  _card(kind, it, t, extra = {}) {
    const m = t ? null : this.vod.meta.get(kind, it);
    return {
      id: it.id, name: (t && (t.title || t.name)) || it.title.replace(/^:\s*/, '') || it.name, year: (t && yearOf(t.release_date || t.first_air_date)) || it.year || 0,
      poster: (t && img(t.poster_path)) || (m && img(m.poster)) || it.logo || '', backdrop: (t && img(t.backdrop_path, 'w1280')) || (m && img(m.backdrop, 'w1280')) || '',
      overview: (t && t.overview) || (m && m.overview) || '', rating: t && t.vote_count >= 20 ? Math.round(t.vote_average * 10) / 10 : it.rating || 0,
      tmdbId: (t && t.id) || null, ext: it.ext, cat: it.cat, ...extra,
    };
  }

  async _pool(jobs, n = 12) {
    let i = 0;
    const worker = async () => { while (i < jobs.length) { const j = jobs[i++]; try { await j(); } catch { /* one lookup failing keeps the rest */ } } };
    await Promise.all(Array.from({ length: Math.min(n, jobs.length) }, worker));
  }

  // Movies and episodes started but not finished, newest first (episodes grouped by show).
  _continue(kind, idx, locked) {
    const C = this.vod.curator, data = this.progress.data || {};
    const rows = Object.entries(data).filter(([k, p]) => k.startsWith(kind === 'movies' ? 'm-' : 'e-') && !p.watched && !p.off && p.pos >= 15 && (!p.dur || p.pos < p.dur * 0.95))
      .sort((a, b) => b[1].at - a[1].at);
    const out = [], seen = new Set();
    for (const [k, p] of rows) {
      const id = kind === 'movies' ? k.slice(2) : p.s;
      if (!id || seen.has(id)) continue;
      const it = idx.byId.get(String(id));
      if (!it) continue;
      seen.add(id);
      // Something you started stays here, except what parental controls do not allow (unknown rating included).
      if (locked ? C.verdict(kind, it, true) !== 'ok' : !C.prefilter(it, false)) continue;
      out.push({ it, extra: { progress: p.dur ? Math.min(1, p.pos / p.dur) : 0, ...(kind === 'series' && p.label ? { resume: p.label } : {}) } });
      if (out.length >= ROW_MAX) break;
    }
    return out;
  }

  // How many categories and titles that could be on this page are in categories the user hid (Browse all > categories).
  async _hiddenCats(kind, locked) {
    const cats = (await this.vod.categories(kind, true, locked)).filter((c) => !c.blocked && !this.vod.curator.isAdult({ cat: c.name }));
    const hidden = cats.filter((c) => c.hidden);
    return { hidden: hidden.length, of: cats.length, titles: hidden.reduce((n, c) => n + c.count, 0) };
  }

  async home(kind, opts = {}) {
    const r = await this._home(kind, opts);
    // Only what was already started, or nothing at all: say what hidden categories leave out.
    if (!r.rows.some((x) => x.id !== 'continue')) r.hiddenCats = await this._hiddenCats(kind, !!opts.locked);
    return r;
  }

  async _home(kind, { locked = false } = {}) {
    const C = this.vod.curator, meta = this.vod.meta;
    const idx = await this._index(kind);
    const rows = [];
    const ok = (it, m) => C.verdict(kind, it, locked, m) === 'ok';

    // continue watching: only the provider and the progress store; TMDB facts when they are known
    const cont = this._continue(kind, idx, locked);
    if (cont.length) rows.push({ id: 'continue', title: 'Continue watching', items: cont.map(({ it, extra }) => this._card(kind, it, null, extra)) });

    if (!meta.enabled()) {
      // Without TMDB: newest additions and the biggest categories the filters allow.
      const recent = idx.items.filter((it) => ok(it, undefined)).sort((a, b) => b.added - a.added);
      if (recent.length) rows.push({ id: 'recent', title: 'New on your provider', items: recent.slice(0, ROW_MAX).map((it) => this._card(kind, it, null)) });
      const byCat = new Map();
      for (const it of recent) push(byCat, it.cat, it);
      [...byCat.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, 10).forEach(([cat, list]) => {
        rows.push({ id: 'cat:' + cat, title: cat, cat, items: list.sort((a, b) => b.rating - a.rating).slice(0, ROW_MAX).map((it) => this._card(kind, it, null)) });
      });
      const hero = rows.flatMap((r) => r.items).find((c) => c.poster) || null;
      return { kind, needsKey: true, hero, rows, locked };
    }

    const defs = this._defs(kind);
    const got = await Promise.all(defs.map((d) => this._list(d)));
    // Quick filters on TMDB's own list data, then the provider match.
    const region = C.region();
    const matched = defs.map((d, di) => {
      const out = [], seen = new Set();
      for (const t of got[di]) {
        if (!t || !t.id || t.adult || t.media_type === 'person') continue;
        if (region !== 'all' && t.original_language && t.original_language !== 'en') continue;
        if (region === 'us' && Array.isArray(t.origin_country) && t.origin_country.length && !t.origin_country.includes('US')) continue;
        const it = this._match(kind, t, idx);
        if (!it || seen.has(it.id)) continue;
        seen.add(it.id);
        out.push({ t, it });
      }
      return out;
    });

    // TMDB facts (votes, countries, US rating) for every matched title, so the filters can decide.
    const tids = new Set();
    matched.forEach((list) => list.forEach(({ t, it }) => { if (!it.tmdb || String(it.tmdb) === String(t.id)) meta.link(kind, it, t.id); tids.add(t.id); }));
    await this._pool([...tids].slice(0, MAX_DETAILS).map((tid) => () => meta.details(kind, tid)));

    // New on the provider: the newest titles the filters allow, looked up as needed.
    const newest = idx.items.filter((it) => C.prefilter(it, locked) && !this.vod.hidden(kind).has(it.cat) && C.verdict(kind, it, locked) !== 'no')
      .sort((a, b) => b.added - a.added);
    const fresh = (kind === 'movies' ? onePerMovie(newest) : newest).slice(0, 120);
    await this._pool(fresh.filter((it) => meta.get(kind, it) === undefined).slice(0, 60).map((it) => () => meta.lookupNow(kind, it)));

    defs.forEach((d, di) => {
      const items = [];
      for (const { t, it } of matched[di]) {
        if (!ok(it, meta.get(kind, it))) continue;
        // Top 10: numbered among the titles you can actually watch, in TMDB's trending order.
        items.push(this._card(kind, it, t, d[5] ? { rank: items.length + 1 } : {}));
        if (items.length >= (d[5] ? 10 : ROW_MAX)) break;
      }
      if (items.length) rows.push({ id: d[0], title: d[1], items, ranked: !!d[5] });
    });
    const recent = fresh.filter((it) => ok(it, meta.get(kind, it))).slice(0, ROW_MAX);
    if (recent.length) {
      const after = ['popular', 'trending', 'continue'].map((id) => rows.findIndex((r) => r.id === id)).find((i) => i >= 0);
      rows.splice(after === undefined ? 0 : after + 1, 0, { id: 'recent', title: 'New on your provider', items: recent.map((it) => this._card(kind, it, null)) });
    }
    const hero = rows.filter((r) => r.id !== 'continue').flatMap((r) => r.items).find((c) => c.backdrop) || null;
    return { kind, hero, rows, locked, region, mainstream: C.mainstream() };
  }
}

module.exports = { Browse };
