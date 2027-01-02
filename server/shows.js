'use strict';
// Monitored TV shows, modeled on Sonarr: pick which episodes to monitor when adding a show, toggle seasons and
// episodes, and let PrimeTV check the provider every few hours and download monitored episodes that are missing.
// Downloads go through the normal download queue, so they show up (and can be cancelled) in the Downloads tab.
const fs = require('fs');
const path = require('path');
const { cleanSize } = require('./downloads');

// Same choices as Sonarr's "Monitor" list when adding a series, adapted to a provider library.
const MONITOR = {
  all: 'All episodes',
  future: 'Future episodes (new ones only)',
  missing: 'Missing episodes',
  existing: 'Existing episodes',
  recent: 'Recent episodes (last 90 days and new)',
  pilot: 'Pilot episode',
  first: 'First season',
  latest: 'Latest season',
  none: 'None',
};
const NEW_SEASONS = { all: 'All new seasons', none: 'No new seasons' };
const ACTIVE = ['queued', 'downloading', 'shrink-queued', 'shrinking'];
const RECENT_MS = 90 * 86400000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sizeOf = (f) => { try { return fs.statSync(f).size; } catch { return 0; } };
const exists = (f) => { try { return fs.statSync(f).isFile(); } catch { return false; } };
const asMp4 = (f) => f.replace(/\.[^.\\/]+$/, '') + '.mp4';

class Shows {
  constructor({ cfg, dataDir, vod, downloads }) {
    this.cfg = cfg; this.vod = vod; this.downloads = downloads;
    this.file = path.join(dataDir, 'shows.json');
    try { this.items = JSON.parse(fs.readFileSync(this.file, 'utf8')).filter((s) => s && s.id && s.monitor in MONITOR); } catch { this.items = []; }
    this.state = { checking: false, lastCheck: 0, lastError: null, queued: 0 };
    try { Object.assign(this.state, JSON.parse(fs.readFileSync(this.file + '.state', 'utf8')), { checking: false }); } catch { /* none */ }
    this.timer = setInterval(() => this._tick(), 60000);
    this.timer.unref();
    this.startTimer = setTimeout(() => this._tick(), 30000);
    this.startTimer.unref();
  }

  save() {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.items, null, 2));
    fs.renameSync(tmp, this.file);
    fs.writeFileSync(this.file + '.state', JSON.stringify({ lastCheck: this.state.lastCheck, lastError: this.state.lastError, queued: this.state.queued }));
  }

  get(id) { return this.items.find((s) => s.id === String(id)) || null; }
  options() { return { monitor: MONITOR, newSeasons: NEW_SEASONS, defaults: this.defaults() }; }
  defaults() {
    const c = this.cfg.get();
    return { monitor: c.tvMonitor in MONITOR ? c.tvMonitor : 'all', newSeasons: c.tvNewSeasons in NEW_SEASONS ? c.tvNewSeasons : 'all', specials: !!c.tvSpecials };
  }

  // ---- files ----
  // Where an episode is (or would be) saved; null when it is not on disk.
  fileOf(show, season, e, s = this.get(show.id)) {
    const cands = [];
    if (s && s.got && s.got[e.id]) cands.push(this.downloads.resolve(s.got[e.id]));
    for (const rel of this.downloads.episodeRels(show, season, e)) {
      const f = this.downloads.abs(rel);
      cands.push(f, asMp4(f), this.downloads.resolve(rel), this.downloads.resolve(asMp4(rel)));
    }
    return cands.find((x) => x && exists(x)) || null;
  }

  // A download of an episode of a monitored show finished: remember the file (so deleting it later is noticed).
  downloaded(job) {
    const src = job && job.source;
    if (!src || src.type !== 'episode' || !src.seriesId) return;
    const s = this.get(src.seriesId);
    const rel = s && this.downloads.relOf(job.file);
    if (!rel) return;
    s.got = s.got || {};
    s.got[src.id] = rel;
    this.save();
  }

  // The queue entry for an episode, in whichever folder (kids or not): one in progress, else the newest.
  _jobOf(show, season, e) {
    const jobs = [false, true].map((kids) => this.downloads.jobFor(this.downloads.abs(this.downloads.episodeRel(show, season, e, kids)))).filter(Boolean);
    return jobs.find((j) => ACTIVE.includes(j.status)) || jobs.sort((a, b) => b.at - a.at)[0] || null;
  }

  _airedAt(e) {
    const t = Date.parse(e.airDate || '');
    return Number.isFinite(t) ? t : (e.added ? e.added * 1000 : 0);
  }

  // Sonarr-style presets: decide which episodes and seasons are monitored.
  _apply(s, show, { monitor, newSeasons, specials }) {
    s.monitor = monitor; s.newSeasons = newSeasons; s.specials = !!specials;
    s.seasons = {}; s.eps = {};
    const real = show.seasons.filter((x) => x.season > 0).map((x) => x.season);
    const first = real.length ? Math.min(...real) : 1, latest = real.length ? Math.max(...real) : 1;
    const now = Date.now();
    for (const se of show.seasons) {
      const n = se.season;
      let season;
      if (n === 0 && !s.specials) season = false;
      else season = { all: true, future: true, missing: true, existing: false, recent: true, pilot: false, first: n === first, latest: n === latest, none: false }[monitor];
      s.seasons[n] = season;
      for (const e of se.episodes) {
        let on;
        if (n === 0 && !s.specials) on = false;
        else if (monitor === 'future' || monitor === 'none') on = false;
        else if (monitor === 'missing') on = !this.fileOf(show, n, e, s);
        else if (monitor === 'recent') { const t = this._airedAt(e); on = !t || now - t <= RECENT_MS; }
        else if (monitor === 'pilot') on = n === first && e.num === Math.min(...se.episodes.map((x) => x.num));
        else on = monitor === 'all' || monitor === 'existing' || season;
        s.eps[e.id] = !!on;
      }
    }
  }

  // An episode the provider adds later: monitored when its season is, or when a new season appears and the
  // show monitors new seasons (Sonarr's "Monitor New Seasons").
  _learn(s, show) {
    let changed = false;
    for (const se of show.seasons) {
      if (!(se.season in s.seasons)) {
        s.seasons[se.season] = se.season === 0 ? s.specials : s.newSeasons === 'all' && s.monitor !== 'none';
        changed = true;
      }
      for (const e of se.episodes) {
        if (e.id in s.eps) continue;
        s.eps[e.id] = !!s.seasons[se.season];
        changed = true;
      }
    }
    return changed;
  }

  async add(id, opts = {}) {
    id = String(id || '');
    if (!this.get(id) && !(await this.vod.ensure('series')).byId.has(id)) throw new Error('This show is not on your provider');
    const show = await this.vod.series(id, true);
    const d = this.defaults();
    const o = {
      monitor: opts.monitor in MONITOR ? opts.monitor : d.monitor,
      newSeasons: opts.newSeasons in NEW_SEASONS ? opts.newSeasons : d.newSeasons,
      specials: opts.specials === undefined ? d.specials : !!opts.specials,
    };
    let s = this.get(id);
    if (!s) { s = { id: String(id), addedAt: Date.now(), got: {} }; this.items.push(s); }
    Object.assign(s, { name: show.name, year: show.year, logo: show.logo });
    if (opts.kids !== undefined) s.kids = !!opts.kids;
    if (opts.size !== undefined) s.size = cleanSize(opts.size);
    this._apply(s, show, o);
    this.save();
    const queued = opts.search === false ? 0 : await this._search(s, show);
    return { ...this.pub(s, show), queued };
  }

  remove(id) {
    const n = this.items.length;
    this.items = this.items.filter((s) => s.id !== String(id));
    if (this.items.length !== n) this.save();
    return this.items.length !== n;
  }

  // Save new episodes in the kids folder, or stop doing so. Episodes already saved or queued stay where they are.
  setKids(id, on) {
    const s = this.get(id);
    if (!s) throw new Error('This show is not monitored');
    s.kids = !!on;
    this.save();
    return this.pub(s);
  }

  // File size for episodes from now on, including those still on their way ('' = as in Settings).
  setSize(id, size) {
    const s = this.get(id);
    if (!s) throw new Error('This show is not monitored');
    s.size = cleanSize(size);
    this.save();
    this.downloads.resize(id, s.size);
    return this.pub(s);
  }

  // The episodes on disk, of one season or all.
  files(show, season = null) {
    const s = this.get(show.id);
    return show.seasons.filter((se) => season === null || se.season === +season).flatMap((se) => se.episodes.map((e) => this.fileOf(show, se.season, e, s))).filter(Boolean);
  }

  // A file got another name (shrinking makes it an .mp4): keep track of it, so it does not look deleted.
  relocate(from, to) {
    const old = this.downloads.relOf(from), rel = this.downloads.relOf(to);
    if (!old || !rel || old === rel) return;
    let changed = false;
    for (const s of this.items) for (const [id, f] of Object.entries(s.got || {})) if (f === old) { s.got[id] = rel; changed = true; }
    if (changed) this.save();
  }

  async setSeason(id, season, on) {
    const s = this.get(id);
    if (!s) throw new Error('This show is not monitored');
    const show = await this.vod.series(id);
    const se = show.seasons.find((x) => x.season === +season);
    if (!se) throw new Error('Unknown season');
    s.seasons[se.season] = !!on;
    for (const e of se.episodes) s.eps[e.id] = !!on;
    this.save();
    const queued = on ? await this._search(s, show) : 0;
    return { ...this.pub(s, show), queued };
  }

  async setEpisode(id, episodeId, on) {
    const s = this.get(id);
    if (!s) throw new Error('This show is not monitored');
    const show = await this.vod.series(id);
    if (!show.seasons.some((se) => se.episodes.some((e) => e.id === String(episodeId)))) throw new Error('Unknown episode');
    s.eps[String(episodeId)] = !!on;
    this.save();
    const queued = on ? await this._search(s, show) : 0;
    return { ...this.pub(s, show), queued };
  }

  // ---- finding and downloading missing episodes ----
  async _search(s, show) {
    this._learn(s, show);
    const unmonitorDeleted = this.cfg.get().tvUnmonitorDeleted !== false;
    const want = [];
    for (const se of show.seasons) for (const e of se.episodes) {
      const f = this.fileOf(show, se.season, e, s);
      if (f) { const rel = this.downloads.relOf(f); if (rel && s.got[e.id] !== rel) s.got[e.id] = rel; continue; }
      if (!s.eps[e.id]) continue;
      if (s.got[e.id] && unmonitorDeleted) { s.eps[e.id] = false; delete s.got[e.id]; continue; }   // deleted by you: leave it gone
      const job = this._jobOf(show, se.season, e);
      if (job && ACTIVE.includes(job.status)) continue;
      want.push(e.id);
    }
    s.lastSearch = Date.now();
    s.snap = { id: show.id, name: show.name, year: show.year, logo: show.logo, seasons: show.seasons };   // for counts without asking the provider
    this.save();
    if (!want.length) return 0;
    const jobs = await this.downloads.addEpisodes(s.id, { episodeIds: want, origin: 'shows', show, kids: !!s.kids, size: s.size });
    return jobs.filter((j) => j.status === 'queued' || j.status === 'downloading').length;
  }

  async _tick() {
    const hours = Math.max(0.25, +this.cfg.get().tvCheckHours || 3);
    if (this.state.checking || Date.now() - this.state.lastCheck < hours * 3600000) return;
    if (!this.items.length) { this.state.lastCheck = Date.now(); return; }
    await this.check().catch(() => {});
  }

  // Ask the provider for every monitored show's current episode list and queue what is missing.
  async check(onlyId) {
    if (this.state.checking) return this.status();
    this.state.checking = true;
    let queued = 0;
    const errors = [];
    try {
      for (const s of this.items.filter((x) => !onlyId || x.id === String(onlyId))) {
        try {
          const show = await this.vod.series(s.id, true);
          Object.assign(s, { name: show.name, logo: show.logo || s.logo });
          queued += await this._search(s, show);
          s.lastError = null;
        } catch (e) { s.lastError = e.message; errors.push(`${s.name}: ${e.message}`); }
        await sleep(200);   // be gentle with the provider
      }
      this.state.lastError = errors.length ? errors.slice(0, 3).join('; ') : null;
      this.state.queued = queued;
    } finally {
      this.state.checking = false;
      if (!onlyId) this.state.lastCheck = Date.now();
      this.save();
    }
    return { ...this.status(), queued };
  }

  status() {
    const hours = Math.max(0.25, +this.cfg.get().tvCheckHours || 3);
    return { ...this.state, everyHours: hours, next: this.items.length ? this.state.lastCheck + hours * 3600000 : null };
  }

  // ---- what the UI shows ----
  // Per-episode status for a show (monitored or not): downloaded / downloading / queued / failed / missing / unmonitored.
  episodes(show) {
    const s = this.get(show.id);
    const out = {}, shrinking = this.downloads.shrinkingFiles();
    for (const se of show.seasons) for (const e of se.episodes) {
      const f = this.fileOf(show, se.season, e, s);
      const job = this._jobOf(show, se.season, e);
      const monitored = s ? !!s.eps[e.id] : false;
      let status;
      if (f && !(job && ['queued', 'downloading'].includes(job.status))) status = 'downloaded';
      else if (job && ['queued', 'downloading', 'failed'].includes(job.status)) status = job.status;
      else status = monitored ? 'missing' : 'unmonitored';
      const rel = f ? this.downloads.relOf(f) : null;
      out[e.id] = { status, monitored, file: rel, playable: !!rel && /\.(mp4|m4v|webm)$/i.test(rel), progress: job && job.total ? job.bytes / job.total : 0, error: job && job.status === 'failed' ? job.error : '',
        ...(f ? { size: sizeOf(f) } : {}), ...(f && shrinking.has(path.resolve(f)) ? { shrinking: shrinking.get(path.resolve(f)) } : {}) };
    }
    return out;
  }

  pub(s, show) {
    const out = { id: s.id, name: s.name, year: s.year, logo: s.logo, monitor: s.monitor, monitorLabel: MONITOR[s.monitor],
      newSeasons: s.newSeasons, specials: s.specials, kids: !!s.kids, size: s.size || '', seasons: s.seasons, addedAt: s.addedAt, lastSearch: s.lastSearch || 0, lastError: s.lastError || null };
    if (show) {
      const st = Object.values(this.episodes(show));
      out.counts = {
        total: st.length, monitored: st.filter((x) => x.monitored).length, downloaded: st.filter((x) => x.status === 'downloaded').length,
        missing: st.filter((x) => x.status === 'missing' || x.status === 'failed').length, active: st.filter((x) => x.status === 'queued' || x.status === 'downloading').length,
      };
    }
    return out;
  }

  // The "my shows" list: counts come from the cached episode lists, so this never waits on the provider.
  list() {
    return this.items.map((s) => {
      return this.pub(s, this.vod.cachedSeries(s.id) || s.snap || null);
    });
  }

  shutdown() { clearInterval(this.timer); clearTimeout(this.startTimer); }
}

module.exports = { Shows, MONITOR, NEW_SEASONS };
