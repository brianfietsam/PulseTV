'use strict';
// TV discovery: what is trending, popular, airing and new right now (TMDB), limited to the shows your provider carries.
// TMDB's lists are fetched a few pages deep, matched against the provider's series catalog (TMDB id first, then title + year),
// and only the matches get a details lookup (latest / next episode), cached on disk.
const fs = require('fs');
const path = require('path');
const { parseVodName, norm, bestCopy } = require('./vod');

const DAY = 86400000;
const LIST_TTL = 6 * 3600 * 1000;
const DETAIL_TTL = 12 * 3600 * 1000;
const PAGES = 5;            // 20 shows per page per list
const MAX_DETAILS = 250;
const RECENT_DAYS = 30, NEW_DAYS = 180, SOON_DAYS = 8;

const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);
const yearOf = (d) => +String(d || '').slice(0, 4) || 0;
const dateOf = (d) => { const t = Date.parse(d); return Number.isFinite(t) ? t : null; };
const img = (p) => (p ? `https://image.tmdb.org/t/p/w342${p}` : '');
const push = (m, k, v) => { const a = m.get(k); if (a) a.push(v); else m.set(k, [v]); };

const FILTERS = ['all', 'trending', 'popular', 'airing', 'recent', 'new'];
const SORTS = {
  popularity: (a, b) => b.popularity - a.popularity,
  trending: (a, b) => (a.trending || 1e9) - (b.trending || 1e9) || b.popularity - a.popularity,
  latest: (a, b) => ((b.lastEp && b.lastEp.date) || 0) - ((a.lastEp && a.lastEp.date) || 0) || b.popularity - a.popularity,
  rating: (a, b) => (b.rating || 0) - (a.rating || 0) || b.popularity - a.popularity,
  added: (a, b) => b.provider.added - a.provider.added || b.popularity - a.popularity,
};

class TvDiscover {
  constructor({ tmdb, vod, dataDir }) {
    this.tmdb = tmdb; this.vod = vod;
    this.file = path.join(dataDir, 'tv-details.json');
    this.cand = null; this.loading = null; this.saveT = null;
    this.details = new Map();
    try {
      for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(this.file, 'utf8')))) if (Date.now() - v.at < DETAIL_TTL) this.details.set(+k, v);
    } catch { /* no cache yet */ }
  }

  invalidate() { this.cand = null; }

  async _pages(p, params) {
    const out = [];
    for (let page = 1; page <= PAGES; page++) {
      const j = await this.tmdb._get(p, { ...params, page: String(page) });
      out.push(...(j.results || []));
      if (page >= (j.total_pages || 1)) break;
    }
    return out;
  }

  // Every show on any of TMDB's lists, tagged with the lists it is on (and its rank where the order means something).
  async _candidates() {
    if (this.cand && Date.now() - this.cand.at < LIST_TTL) return this.cand;
    if (!this.loading) {
      this.loading = (async () => {
        const now = Date.now();
        const lists = [
          ['trending', true, '/trending/tv/week', {}],
          ['popular', true, '/tv/popular', {}],
          ['airing', false, '/tv/on_the_air', {}],
          ['recent', false, '/discover/tv', { sort_by: 'popularity.desc', include_adult: 'false', 'vote_count.gte': '5', 'air_date.gte': ymd(now - RECENT_DAYS * DAY), 'air_date.lte': ymd(now) }],
          ['new', false, '/discover/tv', { sort_by: 'popularity.desc', include_adult: 'false', 'first_air_date.gte': ymd(now - NEW_DAYS * DAY), 'first_air_date.lte': ymd(now) }],
        ];
        const got = await Promise.allSettled(lists.map(([, , p, params]) => this._pages(p, params)));
        if (got.every((g) => g.status === 'rejected')) throw got[0].reason;
        const shows = new Map();
        got.forEach((g, li) => {
          if (g.status !== 'fulfilled') return;
          const [tag, ranked] = lists[li];
          g.value.forEach((s, i) => {
            if (!s || !s.id || !(s.name || s.original_name)) return;
            let x = shows.get(s.id);
            if (!x) {
              shows.set(s.id, x = { id: s.id, name: s.name || s.original_name, original: s.original_name || '', first: s.first_air_date || '',
                poster: s.poster_path || '', overview: s.overview || '', popularity: 0, rating: s.vote_count >= 20 ? s.vote_average : null, tags: {} });
            }
            x.popularity = Math.max(x.popularity, s.popularity || 0);
            if (!x.tags[tag]) x.tags[tag] = ranked ? i + 1 : true;
          });
        });
        return (this.cand = { at: Date.now(), shows: [...shows.values()] });
      })().finally(() => { this.loading = null; });
    }
    return this.loading;
  }

  // Provider series by TMDB id and by every normalised spelling of the title (hidden categories left out).
  _index(items, hidden, locked) {
    const byTmdb = new Map(), byTitle = new Map(), C = this.vod.curator;
    for (const it of items) {
      if (hidden.has(it.cat) || (C && !C.prefilter(it, locked))) continue;
      if (it.tmdb) push(byTmdb, String(it.tmdb), it);
      const p = parseVodName(it.name);
      for (const t of new Set([...p.titles, norm(it.title)])) if (t) push(byTitle, t, it);
    }
    return { byTmdb, byTitle };
  }

  // pick: which of several copies (languages, 4K...); by default the one the provider updated most recently.
  _match(show, idx, pick = (c) => c.reduce((a, b) => (b.added > a.added ? b : a))) {
    let c = idx.byTmdb.get(String(show.id)) || [];
    if (!c.length) {
      const y = yearOf(show.first);
      for (const t of new Set([norm(show.name), norm(show.original)].filter(Boolean))) {
        for (const it of idx.byTitle.get(t) || []) if (!y || !it.year || Math.abs(it.year - y) <= 1) c.push(it);
      }
    }
    return c.length ? pick(c) : null;
  }

  async _detail(id) {
    const hit = this.details.get(id);
    if (hit && Date.now() - hit.at < DETAIL_TTL) return hit;
    try {
      const d = await this.tmdb.find('/tv/' + id);
      const ep = (e) => (e && e.air_date ? { season: e.season_number || 0, num: e.episode_number || 0, name: e.name || '', date: dateOf(e.air_date) } : null);
      const v = d ? {
        at: Date.now(), status: d.status || '', seasons: d.number_of_seasons || 0, last: ep(d.last_episode_to_air), next: ep(d.next_episode_to_air),
        genres: (d.genres || []).map((g) => g.name).slice(0, 3).join(', '), network: ((d.networks || [])[0] || {}).name || '',
      } : { at: Date.now() };
      this.details.set(id, v);
      this._save();
      return v;
    } catch { return hit || null; }   // keep the list even when one lookup fails
  }

  _save() {
    if (this.saveT) return;
    this.saveT = setTimeout(() => {
      this.saveT = null;
      try { fs.writeFileSync(this.file, JSON.stringify(Object.fromEntries(this.details))); } catch { /* ignore */ }
    }, 2000);
    this.saveT.unref();
  }

  async _allDetails(ids) {
    const out = new Array(ids.length);
    let i = 0;
    const worker = async () => { while (i < ids.length) { const n = i++; out[n] = await this._detail(ids[n]); } };
    await Promise.all(Array.from({ length: 8 }, worker));
    return out;
  }

  async list({ filter, sort, locked = false } = {}) {
    filter = FILTERS.includes(filter) ? filter : 'all';
    const cmp = SORTS[sort] || SORTS.popularity;
    const [cand, lib] = await Promise.all([this._candidates(), this.vod.ensure('series')]);
    const idx = this._index(lib.items, this.vod.hidden('series'), locked);

    // Most popular first, so when two TMDB shows land on the same provider entry the bigger one keeps it.
    const seen = new Set();
    let matched = [];
    for (const s of [...cand.shows].sort((a, b) => b.popularity - a.popularity)) {
      const p = this._match(s, idx);
      if (p && !seen.has(p.id)) { seen.add(p.id); matched.push({ s, p }); }
    }
    // Region, mainstream and parental filters need TMDB's countries, votes and US rating for each match.
    const meta = this.vod.meta, C = this.vod.curator;
    if (C) {
      matched.forEach(({ s, p }) => { if (!p.tmdb || String(p.tmdb) === String(s.id)) meta.link('series', p, s.id); });
      const ids = matched.slice(0, MAX_DETAILS).map((x) => x.s.id);
      let n = 0;
      await Promise.all(Array.from({ length: 8 }, async () => { while (n < ids.length) { const id = ids[n++]; await meta.details('series', id).catch(() => null); } }));
      matched = matched.filter(({ p }) => C.verdict('series', p, locked) === 'ok');
    }
    const det = await this._allDetails(matched.slice(0, MAX_DETAILS).map((m) => m.s.id));

    const now = Date.now();
    const all = matched.map(({ s, p }, i) => {
      const d = det[i] || {};
      const first = dateOf(s.first), last = d.last || null, next = d.next || null;
      return {
        tmdbId: s.id, name: s.name, year: yearOf(s.first) || p.year || 0, poster: img(s.poster) || p.logo, overview: s.overview,
        popularity: Math.round(s.popularity), rating: s.rating, firstAir: first,
        trending: s.tags.trending || null, popularRank: s.tags.popular || null,
        airing: !!s.tags.airing || !!(next && next.date && next.date - now < SOON_DAYS * DAY) || !!(last && last.date && now - last.date < SOON_DAYS * DAY),
        recent: !!s.tags.recent || !!(last && last.date && now - last.date < RECENT_DAYS * DAY),
        isNew: !!s.tags.new || !!(first && now - first < NEW_DAYS * DAY && first <= now),
        status: d.status || '', seasons: d.seasons || 0, network: d.network || '', genres: d.genres || '', lastEp: last, nextEp: next,
        provider: { id: p.id, name: p.name, logo: p.logo, cat: p.cat, year: p.year, added: p.added > 1e12 ? p.added : p.added * 1000 },
      };
    });
    const keep = {
      all: () => true, trending: (x) => !!x.trending, popular: (x) => !!x.popularRank,
      airing: (x) => x.airing, recent: (x) => x.recent || x.airing, new: (x) => x.isNew,
    };
    const counts = Object.fromEntries(FILTERS.map((f) => [f, all.filter(keep[f]).length]));
    const items = all.filter(keep[filter]).sort(cmp);
    return { items, counts, filter, region: this.tmdb.region(), updated: cand.at, checked: cand.shows.length };
  }
}

const MOVIE_FILTERS = ['all', 'trending', 'popular', 'new', 'theaters', 'streaming', 'soon'];
const RELEASE_LISTS = { theaters: 'theaters', streaming: 'streaming', soon: 'upcoming' };   // filter -> server/tmdb.js list
const NEW_MOVIE_DAYS = 365;
const FAR = 8.64e15;
const MOVIE_SORTS = {
  popularity: SORTS.popularity, trending: SORTS.trending, rating: SORTS.rating,
  release: (a, b) => (b.release || 0) - (a.release || 0) || b.popularity - a.popularity,
  soonest: (a, b) => (a.release || FAR) - (b.release || FAR) || b.popularity - a.popularity,
  added: (a, b) => (b.provider ? b.provider.added : 0) - (a.provider ? a.provider.added : 0) || b.popularity - a.popularity,
};

// The movies counterpart. Trending, popular and new list what the provider carries, like the shows do; in theaters,
// streaming and coming soon also list movies it does not have yet, so they can be put on the watchlist.
class MovieDiscover extends TvDiscover {
  // releaseShown(tmdbId): does the release filter (server/releasefilter.js) let this movie into the release lists?
  constructor({ tmdb, vod, watchlist, dataDir, releaseShown = async () => true }) {
    super({ tmdb, vod, dataDir });
    this.watchlist = watchlist; this.releaseShown = releaseShown;
  }

  async _candidates() {
    if (this.cand && Date.now() - this.cand.at < LIST_TTL) return this.cand;
    if (!this.loading) {
      this.loading = (async () => {
        const now = Date.now();
        const lists = [
          ['trending', this._pages('/trending/movie/week', {})],
          ['popular', this._pages('/movie/popular', { region: 'US' })],
          ['new', this._pages('/discover/movie', { sort_by: 'popularity.desc', include_adult: 'false', 'vote_count.gte': '50',
            'primary_release_date.gte': ymd(now - NEW_MOVIE_DAYS * DAY), 'primary_release_date.lte': ymd(now) })],
          ...Object.entries(RELEASE_LISTS).map(([tag, list]) => [tag, this.tmdb.list(list)]),
        ];
        const got = await Promise.allSettled(lists.map((l) => l[1]));
        if (got.every((g) => g.status === 'rejected')) throw got[0].reason;
        const movies = new Map();
        got.forEach((g, li) => {
          if (g.status !== 'fulfilled') return;
          const tag = lists[li][0], shaped = tag in RELEASE_LISTS;
          g.value.forEach((m, i) => {
            if (!m || !m.id || !m.title || m.adult) return;
            let x = movies.get(m.id);
            if (!x) movies.set(m.id, x = { id: m.id, popularity: 0, tags: {} });
            if (shaped) {
              Object.assign(x, { name: m.title, original: m.originalTitle || '', first: m.theatrical ? ymd(m.theatrical) : m.year ? String(m.year) : '', poster: m.poster, overview: m.overview,
                rating: m.rating, theatrical: m.theatrical, digital: m.digital, digitalEstimate: m.digitalEstimate, cert: m.certification });
            } else if (!x.name) {
              Object.assign(x, { name: m.title, original: m.original_title || '', first: m.release_date || '', poster: img(m.poster_path), overview: m.overview || '',
                rating: m.vote_count >= 20 ? m.vote_average : null });
            }
            x.popularity = Math.max(x.popularity, m.popularity || 0);
            if (!x.tags[tag]) x.tags[tag] = i + 1;
          });
        });
        const cand = { at: now, shows: [...movies.values()] };
        // A list that failed is tried again on the next look instead of staying empty for hours.
        return got.every((g) => g.status === 'fulfilled') ? (this.cand = cand) : cand;
      })().finally(() => { this.loading = null; });
    }
    return this.loading;
  }

  // The catalogue is large (hundreds of thousands of titles): index it once per provider refresh and filter setting.
  _movieIndex(lib, locked) {
    const hidden = this.vod.hidden('movies'), C = this.vod.curator;
    const sig = [lib.at, locked, C.region(), ...hidden].join('\u0001');
    if (!this.idx || this.idx.sig !== sig) {
      const usable = lib.items.filter((it) => !C.isAdult(it) && !parseVodName(it.name).lowQuality);
      this.idx = { sig, ...this._index(usable, hidden, locked) };
    }
    return this.idx;
  }

  invalidate() { super.invalidate(); this.idx = null; }

  async list({ filter, sort, locked = false, unfiltered = false } = {}) {
    filter = MOVIE_FILTERS.includes(filter) ? filter : 'all';
    const cmp = MOVIE_SORTS[sort] || MOVIE_SORTS.popularity;
    const [cand, lib] = await Promise.all([this._candidates(), this.vod.ensure('movies')]);
    const idx = this._movieIndex(lib, locked);
    const meta = this.vod.meta, C = this.vod.curator, now = Date.now();

    const seen = new Set();
    const found = [...cand.shows].sort((a, b) => b.popularity - a.popularity).map((s) => {
      let p = this._match(s, idx, bestCopy);
      if (p && seen.has(p.id)) p = null; else if (p) seen.add(p.id);
      return { s, p };
    });
    // Region, mainstream and parental filters need TMDB's countries, votes and US rating for each match.
    const have = found.filter((x) => x.p);
    have.forEach(({ s, p }) => { if (!p.tmdb || String(p.tmdb) === String(s.id)) meta.link('movies', p, s.id); });
    let n = 0;
    await Promise.all(Array.from({ length: 8 }, async () => { while (n < have.length) { const { s } = have[n++]; await meta.details('movies', s.id).catch(() => null); } }));

    const isRelease = (s) => Object.keys(RELEASE_LISTS).some((t) => s.tags[t]);
    const shown = await Promise.all(found.map(({ s }) => unfiltered || !isRelease(s) || this.releaseShown(s.id)));

    const all = found.map(({ s, p }, i) => {
      const release = s.theatrical || dateOf(s.first);
      const listed = isRelease(s);
      const w = this.watchlist.get(s.id);
      return {
        ok: !!p && C.verdict('movies', p, locked) === 'ok',
        // Too new for the vote counts the mainstream filter reads: release lists answer to parental controls and the release filter.
        big: shown[i],
        listed: listed && (p ? !locked || C.verdict('movies', p, true) === 'ok' : C.certAllowed(s.cert, locked)),
        tmdbId: s.id, name: s.name, year: yearOf(s.first) || (p && p.year) || 0, poster: s.poster || (p && p.logo) || '', overview: s.overview,
        popularity: Math.round(s.popularity), rating: s.rating, release, theatrical: s.theatrical || null, digital: s.digital || null, digitalEstimate: s.digitalEstimate || null,
        cert: s.cert || '', trending: s.tags.trending || null, popularRank: s.tags.popular || null,
        theaters: !!s.tags.theaters, streaming: !!s.tags.streaming, soon: !!s.tags.soon,
        isNew: !!s.tags.new || !!(release && release <= now && now - release < NEW_MOVIE_DAYS * DAY), watch: w ? w.status : null, kids: !!(w && w.kids),
        provider: p ? { id: p.id, name: p.name, logo: p.logo, cat: p.cat, year: p.year, ext: p.ext, added: p.added > 1e12 ? p.added : p.added * 1000 } : null,
      };
    });
    const keep = {
      all: (x) => x.ok, trending: (x) => x.ok && !!x.trending, popular: (x) => x.ok && !!x.popularRank, new: (x) => x.ok && x.isNew,
      theaters: (x) => x.listed && x.big && x.theaters, streaming: (x) => x.listed && x.big && x.streaming, soon: (x) => x.listed && x.big && x.soon,
    };
    const counts = Object.fromEntries(MOVIE_FILTERS.map((f) => [f, all.filter(keep[f]).length]));
    const items = all.filter(keep[filter]).sort(cmp).map(({ ok, listed: _, big, ...x }) => x);
    const hidden = filter in RELEASE_LISTS ? all.filter((x) => x.listed && !x.big && x[filter]).length : 0;
    return { kind: 'movies', items, counts, hidden, filter, region: this.tmdb.region(), updated: cand.at, checked: cand.shows.length };
  }
}

module.exports = { TvDiscover, MovieDiscover };
