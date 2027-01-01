'use strict';
// Xtream VOD: movie + TV-series catalogs, series episode lists, stream URLs, TMDB facts (box office, votes, countries,
// US rating) used by the region / mainstream / parental filters (server/curate.js), and matching the movie library against TMDB movies for the release lists and watchlist.
const { audienceOf } = require('./audience');
const fs = require('fs');
const path = require('path');

const TTL = 6 * 3600 * 1000;
const INFO_TTL = 30 * 60 * 1000;
const BO_RETRY = 7 * 86400 * 1000;   // re-try titles TMDB did not know about after a week

const num = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };

// "EN - The Matrix (1999) 4K [MULTI]" -> { title: 'The Matrix', year: 1999 }
function cleanTitle(raw) {
  let s = String(raw || '');
  let year = 0;
  const ym = s.match(/[(\[]((?:19|20)\d{2})[)\]]/) || s.match(/\s((?:19|20)\d{2})\s*$/);
  if (ym) year = +ym[1];
  s = s.replace(/^\s*(?:\|[A-Z0-9+]{2,6}\||[A-Z]{2,3}\s*[-:|]\s+|\[[^\]]+\]\s*)/, '');
  s = s.replace(/\([^)]*\)|\[[^\]]*\]/g, ' ');
  s = s.replace(/\b(?:4K|UHD|FHD|HD|SD|HEVC|H\.?265|H\.?264|1080p|720p|2160p|BluRay|WEB-?DL|MULTI|DUAL)\b/gi, ' ');
  s = s.replace(/\s+(?:19|20)\d{2}\s*$/, '').replace(/\s+/g, ' ').trim();
  return { title: s, year };
}

// Pre-release rips that show up on providers before the real digital release; never auto-download these.
const LOW_QUALITY = /\b(cam|camrip|hdcam|hd-?cam|ts|hdts|hd-?ts|telesync|telecine|tc|hdtc|scr|screener)\b/i;
const NOISE = /\b(4k|uhd|2160p|1080p|720p|480p|fhd|hd|sd|hq|hevc|h ?26[45]|x26[45]|hdr10?|dolby vision|atmos|web-?dl|web-?rip|webrip|bluray|blu-ray|brrip|bdrip|remux|multi|multisub|multi-sub|subs|subbed|dub|dubbed|vost|vostfr|imax|extended|unrated|directors cut|remastered)\b/gi;
// Leading provider tags such as "EN - ", "|EN| ", "[4K] ", "NF: ", "US| ".
// Titles like "TRON: Legacy" also look like a tag, so matching tries the name with and without prefixes.
const PREFIX = /^\s*(?:[|[({]\s*[^|\])}]{1,14}\s*[|\])}]|[A-Z0-9]{2,5}(?:[-+][A-Z0-9]{2,5})?(?:\s*[:|•»]|\s+-|-\s+))\s*/;

function stripPrefixes(s) {
  let prev;
  do { prev = s; s = s.replace(PREFIX, ''); } while (s !== prev && s);
  return s;
}

function norm(s) {
  return String(s || '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/^(the|a|an) /, '')
    .trim();
}

function matchParts(s) {
  const yearM = s.match(/[([]\s*((?:19|20)\d{2})\s*[)\]]/) || s.match(/(?:^|[\s.-])((?:19|20)\d{2})(?=[\s.)\]-]*(?:$|[[(|]|\b(?:4k|uhd|fhd|hd|1080p|720p|2160p|multi)\b))/i);
  const year = yearM ? +yearM[1] : null;
  if (yearM) s = s.slice(0, yearM.index) + ' ' + s.slice(yearM.index + yearM[0].length);
  s = s.replace(/[[({][^\])}]*[\])}]/g, ' ').replace(/\./g, ' ').replace(NOISE, ' ');
  return { title: norm(s), year };
}

// "EN - Dune: Part Two (2024) [4K]" -> { title: "dune part two", titles: [...], year: 2024, uhd: true }
function parseVodName(name) {
  const raw = String(name || '');
  const a = matchParts(stripPrefixes(raw)), b = matchParts(raw);
  return { title: a.title, titles: [...new Set([a.title, b.title].filter(Boolean))], year: a.year || b.year,
    uhd: /\b(4k|uhd|2160p)\b/i.test(raw), lowQuality: LOW_QUALITY.test(raw.replace(/[._]/g, ' ')) };
}

// Best VOD entry for a movie, or null. tmdb id match wins; otherwise exact normalised title (+ year when known).
function findMatch(movie, vodItems) {
  const titles = new Set([norm(movie.title), norm(movie.originalTitle)].filter(Boolean));
  let best = null, bestScore = -Infinity;
  for (const v of vodItems) {
    if (v.p.lowQuality) continue;
    let score;
    if (v.tmdb && String(v.tmdb) === String(movie.id)) score = 100;
    else {
      if (!v.p.titles.some((t) => titles.has(t))) continue;
      if (movie.year && v.p.year) { if (Math.abs(movie.year - v.p.year) > 1) continue; score = 20; }
      else score = 5;   // no year on one side: title-only match
    }
    if (v.p.uhd) score -= 3;        // prefer 1080p over huge 4K files when both exist
    if (score > bestScore) { bestScore = score; best = v; }
  }
  return best;
}

// Of several provider copies of one title: not a huge 4K file (1080p plays more widely) or an alternate cut
// when the regular one is there, then the newest.
function bestCopy(items) {
  for (const odd of [(it) => /\b(4k|uhd|2160p)\b/i.test(it.name), isAltCut]) {
    const plain = items.filter((it) => !odd(it));
    if (plain.length) items = plain;
  }
  return items.length ? items.reduce((a, b) => (b.added > a.added ? b : a)) : null;
}
const isAltCut = (it) => /\balt(?:ernat(?:e|ive))?\s+cuts?\b/i.test(it.cat || '');

// A sorted list with one entry per movie (by TMDB id), in the place its best copy has.
function onePerMovie(list) {
  const by = new Map();
  for (const it of list) if (it.tmdb) { const a = by.get(it.tmdb); if (a) a.push(it); else by.set(it.tmdb, [it]); }
  const drop = new Set();
  for (const copies of by.values()) if (copies.length > 1) { const best = bestCopy(copies); copies.forEach((it) => it !== best && drop.add(it)); }
  return drop.size ? list.filter((it) => !drop.has(it)) : list;
}

const MAX_COPIES = 12;                // copies of one movie offered when replacing a download
const META_TTL = 30 * 86400 * 1000;   // TMDB facts (votes, countries, rating) are re-read after a month

// TMDB facts for provider titles: box office, how well known (votes), where from (countries, language) and the US rating.
// ids: provider key ("m<streamId>" / "s<seriesId>") -> { t: tmdb id or 0 when TMDB does not know it, at }
// info: "movie:<tmdbId>" / "tv:<tmdbId>" -> { rev, votes, pop, lang, cc: [...], cert, adult, poster, backdrop, overview, at }
//   shows also: net (US networks / channels), air (last air date), live (in production or returning)
class Meta {
  constructor({ tmdb, dataDir }) {
    this.tmdb = tmdb;
    this.file = path.join(dataDir, 'tmdb-meta.json');
    this.ids = {}; this.info = {};
    try { const c = JSON.parse(fs.readFileSync(this.file, 'utf8')); this.ids = c.ids || {}; this.info = c.info || {}; } catch { /* first run */ }
    // "TMDB does not know it" answers past their week are asked again anyway; dropping them keeps the file small.
    for (const [k, r] of Object.entries(this.ids)) if (!r || (!r.t && !this._idFresh(r))) delete this.ids[k];
    this.queue = []; this.queued = new Set(); this.running = 0; this.saveT = null;
    this.inflight = new Map();
    this.stats = { done: 0, failed: 0, lastError: '' };
  }

  enabled() { return this.tmdb.configured(); }
  static key(kind, id) { return (kind === 'series' ? 's' : 'm') + id; }
  static type(kind) { return kind === 'series' ? 'tv' : 'movie'; }

  _idFresh(r) { return r && (r.t ? Date.now() - r.at < META_TTL : Date.now() - r.at < BO_RETRY); }
  // Show facts saved before 2.6.0 lack the TV network and air dates the mainstream filter now reads: fetch them again.
  _infoFresh(i, type) { return i && Date.now() - i.at < META_TTL && (type !== 'tv' || i.net !== undefined); }

  // TMDB facts for a provider title: an object, null (TMDB does not know it) or undefined (not looked up yet).
  // Facts older than a month are still used while newer ones are fetched, so a page never empties to re-check itself.
  get(kind, item) {
    const r = this.ids[Meta.key(kind, item.id)];
    if (!r) return undefined;
    if (!r.t) return this._idFresh(r) ? null : undefined;
    const i = this.info[Meta.type(kind) + ':' + r.t];
    return i && (kind !== 'series' || i.net !== undefined) ? i : undefined;
  }
  tmdbId(kind, item) { const r = this.ids[Meta.key(kind, item.id)]; return this._idFresh(r) ? r.t : 0; }
  gross(item) { const m = this.get('movies', item); return m && m.rev > 0 ? m.rev : null; }
  known(kind, item) { return this.get(kind, item) !== undefined; }
  fresh(kind, item) {
    const r = this.ids[Meta.key(kind, item.id)], type = Meta.type(kind);
    return !!this._idFresh(r) && (!r.t || !!this._infoFresh(this.info[type + ':' + r.t], type));
  }
  pending() { return this.queue.length + this.running; }
  unknown(kind, items) { let n = 0; for (const it of items) if (!this.known(kind, it)) n++; return n; }

  // A provider title matched to a TMDB title some other way (the discovery and browse lists).
  link(kind, item, tid) {
    const k = Meta.key(kind, item.id), r = this.ids[k];
    if (r && r.t === +tid && this._idFresh(r)) return;
    this.ids[k] = { t: +tid, at: Date.now() };
    this._save();
  }

  // Whatever the user is looking at goes to the front of the line; older, bigger requests wait behind it.
  enqueue(kind, items) {
    if (!this.enabled()) return;
    const fresh = items.filter((it) => !this.fresh(kind, it) && !this.queued.has(Meta.key(kind, it.id))).map((it) => ({ kind, it }));
    const keys = new Set(fresh.map((x) => Meta.key(kind, x.it.id)));
    this.queue = [...fresh, ...this.queue.filter((x) => !keys.has(Meta.key(x.kind, x.it.id)))];
    this._pump();
  }

  _pump() {
    while (this.running < 12 && this.queue.length) {
      const { kind, it } = this.queue.shift();
      const k = Meta.key(kind, it.id);
      this.running++; this.queued.add(k);
      this.lookupNow(kind, it).catch(() => {})
        .finally(() => { this.running--; this.queued.delete(k); this._pump(); });
    }
  }

  // Look one title up now (shared with any lookup of it already running).
  lookupNow(kind, it) {
    const k = Meta.key(kind, it.id);
    if (this.fresh(kind, it)) return Promise.resolve(this.get(kind, it));
    if (!this.inflight.has(k)) {
      this.inflight.set(k, this._lookup(kind, it).catch((e) => {
        this.stats.failed++; this.stats.lastError = e.message;
        if (e.status !== 401 && !this.known(kind, it)) this.ids[k] = { t: 0, at: Date.now() - BO_RETRY + 300000 };   // failed: leave it alone for 5 minutes
        throw e;
      }).finally(() => { this.inflight.delete(k); this._save(); }));
    }
    return this.inflight.get(k);
  }

  async _lookup(kind, it) {
    const k = Meta.key(kind, it.id), type = Meta.type(kind);
    let tid = this._idFresh(this.ids[k]) ? this.ids[k].t : (it.tmdb && +it.tmdb) || 0;
    if (!tid) {
      const { title, year } = cleanTitle(it.name);
      const q = title || it.title;
      if (!q) { this.ids[k] = { t: 0, at: Date.now() }; return null; }
      const y = year || it.year;
      const r = await this.tmdb.find('/search/' + type, { query: q, include_adult: 'false', ...(y ? { [kind === 'series' ? 'first_air_date_year' : 'year']: String(y) } : {}) });
      const hit = r && r.results && r.results[0];
      tid = (hit && hit.id) || 0;
    }
    this.ids[k] = { t: tid, at: Date.now() };
    if (!tid) return null;
    const info = await this.details(kind, tid);
    if (!info) this.ids[k] = { t: 0, at: Date.now() };
    this.stats.done++;
    return info;
  }

  // TMDB facts by TMDB id (cached for a month). null when TMDB has no such title.
  // genres: facts saved before 2.8.0 have no genres; ask again for this one title when they are needed.
  async details(kind, tid, { genres = false } = {}) {
    const type = Meta.type(kind), ik = type + ':' + tid;
    const hit = this.info[ik];
    if (this._infoFresh(hit, type) && !(genres && !hit.gen)) return hit;
    const d = await this.tmdb.find(`/${type}/${encodeURIComponent(tid)}`, { append_to_response: type === 'tv' ? 'content_ratings' : 'release_dates' });
    if (!d) { delete this.info[ik]; return null; }
    let cert = '';
    if (type === 'tv') {
      const us = ((d.content_ratings && d.content_ratings.results) || []).find((r) => r.iso_3166_1 === 'US');
      cert = (us && us.rating) || '';
    } else {
      const us = ((d.release_dates && d.release_dates.results) || []).find((r) => r.iso_3166_1 === 'US');
      const rows = ((us && us.release_dates) || []).filter((r) => r.certification);
      cert = ((rows.find((r) => r.type === 3) || rows[0]) || {}).certification || '';
    }
    const cc = [...new Set([...(d.origin_country || []), ...((d.production_countries || []).map((c) => c.iso_3166_1))].filter(Boolean))];
    const v = { rev: num(d.revenue), votes: num(d.vote_count), pop: Math.round(num(d.popularity)), lang: d.original_language || '', cc,
      gen: (d.genres || []).map((g) => g && g.id).filter(Boolean),
      cert: String(cert).trim().toUpperCase(), adult: !!d.adult, poster: d.poster_path || '', backdrop: d.backdrop_path || '',
      overview: String(d.overview || '').slice(0, 400), at: Date.now() };
    if (type === 'tv') {
      // US broadcast, cable and streaming channels the show airs on, and whether it is on the air now or was lately.
      v.net = (d.networks || []).filter((n) => n && n.name && (!n.origin_country || n.origin_country === 'US')).map((n) => n.name).slice(0, 4);
      v.air = String(d.last_air_date || '').slice(0, 10);
      v.live = !!d.in_production || /^returning/i.test(String(d.status || ''));
    }
    this.info[ik] = v;
    this._save();
    return v;
  }

  // Who a provider title is for (server/audience.js). Never fails: without TMDB the provider's category decides.
  async audience(kind, item) {
    let m = null;
    if (this.enabled()) {
      m = await this.lookupNow(kind, item).catch(() => null);
      if (m && !m.gen) m = await this.details(kind, this.ids[Meta.key(kind, item.id)].t, { genres: true }).catch(() => m);
    }
    return audienceOf({ kind, cat: item.cat, ...(m ? { cert: m.cert, genres: m.gen, adult: m.adult } : {}) });
  }

  // A big catalogue makes this file tens of MB: write it at most every 30 seconds, and without holding up requests.
  _save() {
    if (this.saveT || this.closed) { this.dirty = true; return; }
    this.saveT = setTimeout(async () => {
      this.dirty = false;
      try { await fs.promises.writeFile(this.file + '.tmp', this._json()); if (!this.closed) await fs.promises.rename(this.file + '.tmp', this.file); } catch { /* ignore */ }
      this.saveT = null;
      if (this.dirty) this._save();
    }, Object.keys(this.info).length > 2000 ? 30000 : 2000);
    this.saveT.unref();
  }
  _json() { return JSON.stringify({ ids: this.ids, info: this.info }); }

  shutdown() {
    if (this.closed) return;
    this.closed = true; this.queue = [];
    if (!this.saveT) return;
    clearTimeout(this.saveT);
    try { fs.writeFileSync(this.file + '.exit.tmp', this._json()); fs.renameSync(this.file + '.exit.tmp', this.file); } catch { /* ignore */ }
  }
}

class Vod {
  constructor({ cfg, sources, tmdb, dataDir }) {
    this.cfg = cfg; this.sources = sources; this.tmdb = tmdb; this.dataDir = dataDir;
    this.mem = {};
    this.loading = new Map();
    this.info = new Map();
    this.meta = new Meta({ tmdb, dataDir });
    this.curator = null;   // set by the server (server/curate.js)
  }

  _requireXtream() {
    const s = this.cfg.get().source;
    if (s.type !== 'xtream') throw new Error('Movies and TV shows need an Xtream Codes playlist (M3U has no VOD catalog)');
    if (!s.server || !s.username) throw new Error('Xtream server/username not configured');
    return s;
  }

  async _load(kind) {
    this._requireXtream();
    const [catA, listA, idKey, logoKey] = kind === 'movies'
      ? ['get_vod_categories', 'get_vod_streams', 'stream_id', 'stream_icon']
      : ['get_series_categories', 'get_series', 'series_id', 'cover'];
    const [cats, list] = await Promise.all([this.sources._json(catA), this.sources._json(listA)]);
    if (!Array.isArray(list)) throw new Error('Login rejected or unexpected response from server');
    const catName = new Map((cats || []).map((c) => [String(c.category_id), c.category_name]));
    const categories = (cats || []).map((c) => ({ id: String(c.category_id), name: c.category_name }));
    const items = list.map((x) => {
      const { title, year } = cleanTitle(x.name);
      return {
        id: String(x[idKey]), name: x.name, cat: catName.get(String(x.category_id)) || 'Uncategorized',
        logo: x[logoKey] || '', rating: num(x.rating_5based) ? num(x.rating_5based) * 2 : num(x.rating),
        added: num(x.added || x.last_modified), year: num(x.year) || year || num(String(x.releaseDate || x.release_date || '').slice(0, 4)),
        ext: String(x.container_extension || 'mp4').replace(/[^a-z0-9]/gi, '').slice(0, 5) || 'mp4',
        tmdb: [x.tmdb, x.tmdb_id].map((v) => String(v || '')).find((v) => v && v !== '0') || '', title,
      };
    });
    return { categories, items };
  }

  async ensure(kind, force = false) {
    const file = path.join(this.dataDir, `vod-${kind}.json`);
    const sig = this.sources._sig();
    const m = this.mem[kind];
    if (!force && m && Date.now() - m.at < TTL && m.sig === sig) return m;
    if (!force && !m) {
      try {
        const c = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (c.sig === sig && Date.now() - c.at < TTL) return (this.mem[kind] = this._index(c));
      } catch { /* no cache */ }
    }
    // Pages, badges and the watchlist can all ask at once: share one provider request.
    const key = kind + sig;
    if (!this.loading.has(key)) {
      this.loading.set(key, (async () => {
        const data = await this._load(kind);
        const c = { at: Date.now(), sig, ...data };
        fs.writeFileSync(file, JSON.stringify(c));
        return (this.mem[kind] = this._index(c));
      })().finally(() => this.loading.delete(key)));
    }
    return this.loading.get(key);
  }

  // ---- the movie catalog in the shape findMatch() wants ----
  _matchable(d) {
    // Adult videos never stand in for a movie that happens to share their name.
    if (!d.matchable) d.matchable = d.items.filter((i) => !(this.curator && this.curator.isAdult(i))).map((i) => ({ streamId: i.id, name: String(i.name || ''), ext: i.ext, tmdb: i.tmdb, p: parseVodName(i.name) }));
    return { at: d.at, items: d.matchable };
  }

  async library(force = false) { return this._matchable(await this.ensure('movies', force)); }

  // Already-loaded, still-current library, or null. Never touches the network.
  cachedLibrary() {
    const m = this.mem.movies;
    return m && Date.now() - m.at < TTL && m.sig === this.sources._sig() ? this._matchable(m) : null;
  }

  _index(c) {
    c.byId = new Map(c.items.map((i) => [i.id, i]));
    c.lower = c.items.map((i) => i.name.toLowerCase());
    return c;
  }

  invalidate() {
    this.mem = {}; this.info.clear();
    for (const k of ['movies', 'series']) { try { fs.unlinkSync(path.join(this.dataDir, `vod-${k}.json`)); } catch { /* ignore */ } }
  }

  // Categories the user hid from the movies / tv shows pages.
  hidden(kind) { return new Set(this.cfg.get()[kind === 'movies' ? 'hiddenMovieCategories' : 'hiddenSeriesCategories'] || []); }
  setHidden(kind, names) {
    const list = [...new Set((Array.isArray(names) ? names : []).map(String))].slice(0, 5000);
    this.cfg.update({ [kind === 'movies' ? 'hiddenMovieCategories' : 'hiddenSeriesCategories']: list });
    return list;
  }

  // all: include hidden ones (flagged), for the show / hide panel.
  // Each category says where it is from (region) and whether the region filter or parental controls leave it out (blocked).
  async categories(kind, all = false, locked = false) {
    const d = await this.ensure(kind);
    const counts = new Map(), hidden = this.hidden(kind);
    d.items.forEach((i) => counts.set(i.cat, (counts.get(i.cat) || 0) + 1));
    const cats = d.categories.some((c) => c.name === 'Uncategorized') ? d.categories : [...d.categories, { id: '', name: 'Uncategorized' }];
    const C = this.curator;
    return cats.map((c) => ({ ...c, count: counts.get(c.name) || 0, hidden: hidden.has(c.name),
      region: C ? C.catRegion(c.name) : 'unknown', blocked: C ? !C.catAllowed(c.name, locked) : false, adult: C ? C.isAdult({ cat: c.name }) : false }))
      .filter((c) => c.count && (all ? !(locked && c.blocked) : !c.hidden && !c.blocked));
  }

  // locked: parental controls apply to this request.
  // unfiltered: a search also lists matches in hidden categories and other regions (never while locked).
  // A search reports how many such matches it left out (filtered), so "nothing found" is never a mystery.
  async query({ kind, cat, q, sort, offset = 0, limit = 60, locked = false, unfiltered = false }) {
    const d = await this.ensure(kind);
    const needle = (q || '').toLowerCase().trim();
    const loose = needle && norm(needle);   // "greys anatomy" finds "Grey's Anatomy", "60 minutes" finds "60.Minutes"
    if (loose && !d.normed) d.normed = d.items.map((i) => norm(i.name.replace(/[._]/g, ' ')));
    const hidden = this.hidden(kind);   // an explicitly picked category is shown even if hidden
    const C = this.curator, isMovies = kind === 'movies';
    const waiting = [];
    let list = [], filtered = 0;
    const collect = (matches) => {
      for (let i = 0; i < d.items.length; i++) {
        const it = d.items[i];
        if ((cat && it.cat !== cat) || !matches(i)) continue;
        if (needle && !locked && ((!cat && (hidden.has(it.cat) || (C && C.isAdult(it)))) || (C && !C.prefilter(it, false)))) {
          if (unfiltered) list.push(it); else filtered++;
          continue;
        }
        if (!cat && hidden.has(it.cat)) continue;
        const v = C ? C.verdict(kind, it, locked, undefined, { search: !!needle, picked: !!cat }) : 'ok';
        if (v === 'ok') list.push(it); else if (v === 'pending') waiting.push(it);
      }
    };
    collect((i) => !needle || d.lower[i].includes(needle) || (loose && d.normed[i].includes(loose)));
    // Nothing has those words in its name: try titles that are part of what was typed ("elon musk" finds "Musk").
    if (loose && !list.length && !waiting.length && !filtered) {
      if (!d.titles) d.titles = d.items.map((i) => parseVodName(i.name).title);
      const typed = ` ${loose} `;
      collect((i) => d.titles[i].length > 2 && typed.includes(` ${d.titles[i]} `));
    }
    const adult = (it) => !!C && C.isAdult(it);   // never matched to TMDB: a wrong match would dress them up as a film
    const gross = (it) => (isMovies && !adult(it) ? this.meta.gross(it) : null);
    const cmp = {
      boxoffice: (a, b) => (gross(b) || -1) - (gross(a) || -1) || b.rating - a.rating,
      rating: (a, b) => b.rating - a.rating,
      added: (a, b) => b.added - a.added,
      year: (a, b) => b.year - a.year,
      name: (a, b) => a.title.localeCompare(b.title),
    }[sort === 'boxoffice' && !isMovies ? 'rating' : sort] || ((a, b) => b.added - a.added);
    // Titles still being checked against TMDB (mainstream / parental filters): best candidates first.
    if (waiting.length) this.meta.enqueue(kind, waiting.sort(cmp));
    if (isMovies && sort === 'boxoffice') this.meta.enqueue(kind, list.filter((it) => !adult(it) && !this.meta.known(kind, it)));   // everything in view gets looked up in the background
    list.sort(cmp);
    if (isMovies && !needle && !cat) list = onePerMovie(list);
    const items = list.slice(offset, offset + limit).map((it) => ({
      id: it.id, name: it.title || it.name, cat: it.cat, logo: it.logo, rating: it.rating, year: it.year, ext: it.ext,
      ...(isMovies ? { gross: gross(it) } : {}),
    }));
    this.meta.enqueue(kind, list.slice(offset, offset + limit).filter((it) => !adult(it)));
    return {
      total: list.length, items, checking: waiting.length, filtered,
      boxoffice: isMovies ? { enabled: this.meta.enabled(), pending: this.meta.unknown(kind, list.filter((it) => !adult(it))), queued: this.meta.pending(), lastError: this.meta.stats.lastError } : undefined,
    };
  }

  async movie(id) {
    const d = await this.ensure('movies');
    const m = d.byId.get(String(id));
    if (!m) throw new Error('Unknown movie');
    return m;
  }

  // Every copy of this movie the provider has, this one first, then the likeliest good ones (cam copies last).
  // Same TMDB id, or the same title and year when either copy has no id. Hidden categories count: a better copy may be there.
  async copies(id) {
    const m = await this.movie(id), d = await this.ensure('movies'), C = this.curator;
    if (C && C.isAdult(m)) return [m];
    const all = this._matchable(d).items, me = all.find((v) => v.streamId === m.id);
    const yearOf = (v) => v.p.year || d.byId.get(v.streamId).year;
    const year = yearOf(me), titles = new Set(me.p.titles);
    const same = (v) => {
      if (v.tmdb && me.tmdb) return v.tmdb === me.tmdb;
      if (!v.p.titles.some((t) => titles.has(t))) return false;
      const y = yearOf(v);
      return !y || !year || Math.abs(y - year) <= 1;
    };
    const others = all.filter((v) => v !== me && same(v) && (!C || C.prefilter(d.byId.get(v.streamId), false)));
    others.sort((a, b) => a.p.lowQuality - b.p.lowQuality || d.byId.get(b.streamId).added - d.byId.get(a.streamId).added);
    return [me, ...others].slice(0, MAX_COPIES).map((v) => ({ ...d.byId.get(v.streamId), lowQuality: v.p.lowQuality }));
  }

  // Picture size and bitrate of one copy, as far as the provider tells. Never fails.
  async quality(id) {
    const key = 'q:' + id, hit = this.info.get(key);
    if (hit && Date.now() - hit.at < INFO_TTL) return hit.v;
    let t;
    const slow = new Promise((r) => { t = setTimeout(r, 8000, null); });
    const j = await Promise.race([this.sources._json('get_vod_info', `&vod_id=${encodeURIComponent(id)}`).catch(() => null), slow]);
    clearTimeout(t);
    const i = (j && j.info && !Array.isArray(j.info) && j.info) || {}, s = (i.video && !Array.isArray(i.video) && i.video) || {};
    const v = { width: num(s.width), height: num(s.height), kbps: Math.round(num(i.bitrate)) };
    if (j) this.info.set(key, { at: Date.now(), v });
    return v;
  }

  // Plot, cast etc. for one movie: TMDB when a key is set, filled in with whatever the provider knows.
  async movieInfo(id) {
    const m = await this.movie(id);
    const key = 'm:' + m.id;
    const hit = this.info.get(key);
    if (hit && Date.now() - hit.at < INFO_TTL) return hit.v;
    const j = await this.sources._json('get_vod_info', `&vod_id=${encodeURIComponent(m.id)}`).catch(() => null);
    const p = (j && j.info && !Array.isArray(j.info) && j.info) || {};
    let t = null, complete = true;
    if (this.tmdb.configured() && !(this.curator && this.curator.isAdult(m))) {
      try {
        let tid = m.tmdb || String(p.tmdb_id || p.tmdb || '').replace(/^0$/, '');
        if (!tid && m.title) {
          const r = await this.tmdb.find('/search/movie', { query: m.title, ...(m.year ? { year: String(m.year) } : {}) });
          tid = r && r.results && r.results[0] && r.results[0].id;
        }
        if (tid) t = await this.tmdb.details(tid);
      } catch { complete = false; /* show what the provider has, and ask TMDB again next time */ }
    }
    const pick = (...v) => v.map((x) => String(x || '').trim()).find(Boolean) || '';
    const yt = pick(p.youtube_trailer);
    const v = {
      id: m.id, name: m.title || m.name, providerName: m.name, category: m.cat, ext: m.ext,
      year: m.year || (t && t.year) || 0, poster: pick(t && t.poster, p.movie_image, p.cover_big, m.logo),
      tagline: (t && t.tagline) || '', plot: pick(t && t.overview, p.plot, p.description),
      genres: pick(t && t.genres, p.genre), director: pick(t && t.director, p.director), cast: pick(t && t.cast, p.cast, p.actors),
      runtime: (t && t.runtime) || Math.round(num(p.duration_secs) / 60), certification: (t && t.certification) || '',
      rating: (t && t.rating) || m.rating || 0, gross: t ? this.meta.gross(m) : null,
      trailer: pick(t && t.trailer, /^[\w-]{6,20}$/.test(yt) ? 'https://www.youtube.com/watch?v=' + yt : ''),
    };
    if (complete) this.info.set(key, { at: Date.now(), v });
    return v;
  }

  // Season -> episode list for one series (cached briefly).
  // force: skip the cache (monitored shows checking for new episodes).
  async series(id, force = false) {
    id = String(id);
    const hit = this.info.get(id);
    if (!force && hit && Date.now() - hit.at < INFO_TTL) return hit.v;
    this._requireXtream();
    const base = (await this.ensure('series')).byId.get(id);
    const j = await this.sources._json('get_series_info', `&series_id=${encodeURIComponent(id)}`);
    if (!j || (!j.episodes && !j.info)) throw new Error('Series not found');
    const eps = j.episodes || {};
    const bySeason = new Map();
    Object.keys(eps).forEach((k, gi) => {      // an object keyed by season number, or (some panels) an array of arrays
      const arr = eps[k];
      (Array.isArray(arr) ? arr : []).forEach((e) => {
        const season = num(e.season) || num(k) || gi + 1;
        if (!bySeason.has(season)) bySeason.set(season, []);
        bySeason.get(season).push({
          id: String(e.id), num: num(e.episode_num), title: e.title || '', ext: e.container_extension || 'mp4',
          duration: (e.info && (e.info.duration || e.info.duration_secs)) || '',
          airDate: String((e.info && (e.info.air_date || e.info.releasedate || e.info.release_date)) || e.air_date || '').slice(0, 10).replace(/^0000.*/, ''),
          added: num(e.added), plot: String((e.info && e.info.plot) || '').slice(0, 600),
        });
      });
    });
    const seasons = [...bySeason.entries()].sort((a, b) => a[0] - b[0])
      .map(([season, episodes]) => ({ season, episodes: episodes.sort((a, b) => a.num - b.num) }));
    const info = j.info || {};
    const v = { id, name: (base && (base.title || base.name)) || info.name || 'Series', year: base ? base.year : 0,
      logo: (base && base.logo) || info.cover || '', plot: info.plot || '', genres: info.genre || '', cast: info.cast || '', director: info.director || '', seasons };
    this.info.set(id, { at: Date.now(), v });
    return v;
  }

  // Air dates for the episodes the provider lists without one, from TMDB: { episodeId: 'YYYY-MM-DD' }.
  // Specials are left out: providers number them differently from TMDB.
  async airDates(id) {
    const show = await this.series(id), out = {};
    const gaps = show.seasons.filter((se) => se.season > 0 && se.episodes.some((e) => !e.airDate));
    const base = (await this.ensure('series')).byId.get(String(id));
    if (!gaps.length || !base || !this.meta.enabled()) return out;
    await this.meta.lookupNow('series', base);
    const tid = this.meta.tmdbId('series', base);
    if (!tid) return out;
    const dates = await this.tmdb.episodeDates(tid, gaps.map((se) => se.season));
    for (const se of gaps) for (const e of se.episodes) {
      const d = !e.airDate && dates[`${se.season}:${e.num}`];
      if (d) out[e.id] = d;
    }
    return out;
  }

  // Last episode list fetched for a show (any age), or null. Never touches the network.
  cachedSeries(id) { const hit = this.info.get(String(id)); return hit ? hit.v : null; }

  // Credentials are only ever resolved server-side.
  movieUrl(m) { return this.sources.vodUrl(m.id, m.ext); }
  episodeUrl(e) { const s = this.cfg.get().source; return `${this.sources._base()}/series/${encodeURIComponent(s.username)}/${encodeURIComponent(s.password)}/${e.id}.${e.ext}`; }
}

module.exports = { Vod, Meta, cleanTitle, parseVodName, findMatch, norm, bestCopy, onePerMovie };
