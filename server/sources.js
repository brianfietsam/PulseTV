'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TTL = 6 * 3600 * 1000;
const DAY = 86400000;
const MAX_ARCHIVE_DAYS = 14;
const CACHE_VERSION = 2;   // bump when the cached channel shape changes (v2: catch-up days, server time zone)

// Xtream timeshift wants the programme start as "YYYY-MM-DD:HH-MM" in the provider's own time zone.
function timeshiftStamp(ms, tz) {
  let fmt;
  try { fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }); }
  catch { fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }); }
  const p = Object.fromEntries(fmt.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}:${p.hour}-${p.minute}`;
}

function b64(s) { try { return Buffer.from(s || '', 'base64').toString('utf8'); } catch { return s || ''; } }

function parseM3U(text) {
  const cats = new Map();
  const channels = [];
  let cur = null;
  const head = text.slice(0, 2000).split(/\r?\n/)[0] || '';
  const tvgUrl = ((head.match(/(?:url-tvg|x-tvg-url)="([^",]+)/i) || [])[1]) || '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('#EXTINF')) {
      const attr = (k) => (line.match(new RegExp(k + '="([^"]*)"', 'i')) || [])[1] || '';
      cur = {
        name: line.slice(line.lastIndexOf(',') + 1).trim() || attr('tvg-name'),
        cat: attr('group-title') || 'Uncategorized',
        logo: attr('tvg-logo'),
        epgId: attr('tvg-id'),
      };
    } else if (line && !line.startsWith('#') && cur) {
      cur.url = line;
      cur.id = crypto.createHash('sha1').update(line).digest('hex').slice(0, 12);
      if (!cats.has(cur.cat)) cats.set(cur.cat, { id: cur.cat, name: cur.cat });
      channels.push(cur);
      cur = null;
    }
  }
  return { categories: [...cats.values()], channels, tvgUrl };
}

class Sources {
  constructor(cfg, dataDir) {
    this.cfg = cfg;
    this.cacheFile = path.join(dataDir, 'channels-cache.json');
    this.mem = null;
  }

  _base() { return this.cfg.get().source.server.replace(/\/+$/, ''); }

  async _json(action, extra = '') {
    const s = this.cfg.get().source;
    const url = `${this._base()}/player_api.php?username=${encodeURIComponent(s.username)}&password=${encodeURIComponent(s.password)}&action=${action}${extra}`;
    // Busy providers often drop a connection (TLS reset, socket closed): retry those, not real error replies.
    for (let attempt = 0; ; attempt++) {
      let res;
      try { res = await fetch(url, { headers: { 'User-Agent': this.cfg.get().userAgent }, signal: AbortSignal.timeout(60000) }); }
      catch (e) {
        if (attempt < 2 && e.name !== 'TimeoutError') { await new Promise((r) => setTimeout(r, 1500 * (attempt + 1))); continue; }
        throw e;
      }
      if (!res.ok) throw new Error(`Server replied HTTP ${res.status}`);
      return res.json();
    }
  }

  // Account and server details (player_api.php without an action): we need the server's time zone.
  async _account() {
    const s = this.cfg.get().source;
    const url = `${this._base()}/player_api.php?username=${encodeURIComponent(s.username)}&password=${encodeURIComponent(s.password)}`;
    const res = await fetch(url, { headers: { 'User-Agent': this.cfg.get().userAgent }, signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`Server replied HTTP ${res.status}`);
    return res.json();
  }

  async _load() {
    const s = this.cfg.get().source;
    if (s.type === 'm3u') {
      if (!s.m3uUrl) throw new Error('No playlist URL configured');
      const res = await fetch(s.m3uUrl, { headers: { 'User-Agent': this.cfg.get().userAgent }, signal: AbortSignal.timeout(120000) });
      if (!res.ok) throw new Error(`Playlist download failed: HTTP ${res.status}`);
      return parseM3U(await res.text());
    }
    if (!s.server || !s.username) throw new Error('Xtream server/username not configured');
    const [cats, streams, account] = await Promise.all([this._json('get_live_categories'), this._json('get_live_streams'),
      this._account().catch(() => null)]);
    if (!Array.isArray(streams)) throw new Error('Login rejected or unexpected response from server');
    const catName = new Map((cats || []).map((c) => [String(c.category_id), c.category_name]));
    const categories = (cats || []).map((c) => ({ id: String(c.category_id), name: c.category_name }));
    const channels = streams.map((x) => ({
      id: String(x.stream_id),
      name: x.name,
      cat: catName.get(String(x.category_id)) || 'Uncategorized',
      logo: x.stream_icon || '',
      epgId: x.epg_channel_id || '',
      // catch-up: how many days back the provider keeps this channel (0 = none)
      archive: String(x.tv_archive) === '1' ? Math.min(MAX_ARCHIVE_DAYS, Math.max(1, parseInt(x.tv_archive_duration, 10) || 1)) : 0,
    }));
    const tz = (account && account.server_info && account.server_info.timezone) || 'UTC';
    return { categories, channels, tz };
  }

  async ensure(force = false) {
    if (!force && this.mem && Date.now() - this.mem.at < TTL) return this.mem;
    if (!force && !this.mem) {
      try {
        const c = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'));
        if (c.sig === this._sig() && Date.now() - c.at < TTL) { this._index(c); return this.mem; }
      } catch { /* no cache */ }
    }
    const data = await this._load();
    const c = { at: Date.now(), sig: this._sig(), ...data };
    fs.writeFileSync(this.cacheFile, JSON.stringify(c));
    this._index(c);
    return this.mem;
  }

  _sig() { const s = this.cfg.get().source; return crypto.createHash('sha1').update(CACHE_VERSION + JSON.stringify(s)).digest('hex'); }

  _index(c) {
    c.byId = new Map(c.channels.map((ch) => [ch.id, ch]));
    c.lower = c.channels.map((ch) => ch.name.toLowerCase());
    this.mem = c;
  }

  invalidate() { this.mem = null; try { fs.unlinkSync(this.cacheFile); } catch { /* ignore */ } }

  // block: optional test on a category name; matching channels are left out (parental controls).
  async query({ cat, q, offset = 0, limit = 200, block = null }) {
    const d = await this.ensure();
    const needle = (q || '').toLowerCase().trim();
    const hidden = new Set(this.cfg.get().hiddenCategories || []);
    const favs = cat === '__fav__' ? new Set(this.cfg.get().favorites || []) : null;
    const out = [];
    let total = 0;
    for (let i = 0; i < d.channels.length; i++) {
      const ch = d.channels[i];
      if (favs) { if (!favs.has(ch.id)) continue; } else if (cat ? ch.cat !== cat : hidden.has(ch.cat)) continue;
      if (block && block(ch.cat)) continue;
      if (needle && !d.lower[i].includes(needle)) continue;
      if (total >= offset && out.length < limit) out.push({ id: ch.id, name: ch.name, cat: ch.cat, logo: ch.logo, archive: ch.archive || 0 });
      total++;
    }
    return { total, items: out };
  }

  async getChannel(id) {
    const d = await this.ensure();
    return d.byId.get(String(id)) || null;
  }

  // Credentials are only ever resolved server-side.
  async streamUrl(id) {
    const ch = await this.getChannel(id);
    if (!ch) throw new Error('Unknown channel');
    const s = this.cfg.get().source;
    if (s.type === 'm3u') return ch.url;
    return `${this._base()}/live/${encodeURIComponent(s.username)}/${encodeURIComponent(s.password)}/${ch.id}.ts`;
  }

  // Account status (connections in use, expiry); null for M3U playlists.
  async accountInfo() { return this.cfg.get().source.type === 'xtream' ? this._account() : null; }

  // ---- catch-up (the provider's archive of past programmes) ----
  // The window that can still be replayed on a channel: [from, now).
  archiveWindow(ch, now = Date.now()) {
    if (!ch || !ch.archive || this.cfg.get().source.type !== 'xtream') return null;
    return { from: now - ch.archive * DAY, to: now };
  }

  // Checks a requested replay against the channel's archive; returns the clipped { start, end } or throws.
  async archiveRange(id, start, end) {
    const ch = await this.getChannel(id);
    if (!ch) throw Object.assign(new Error('Unknown channel'), { status: 404 });
    const w = this.archiveWindow(ch);
    if (!w) throw Object.assign(new Error(`${ch.name} has no catch-up archive on your provider`), { status: 400 });
    start = Math.floor(+start / 60000) * 60000;      // timeshift works in whole minutes
    end = Math.min(+end, w.to);
    if (!(start > 0) || !(end > start)) throw Object.assign(new Error('Invalid catch-up time range'), { status: 400 });
    if (start < w.from - 60000) throw Object.assign(new Error(`That is older than the ${ch.archive}-day archive of ${ch.name}`), { status: 400 });
    if (end - start > 12 * 3600000) throw Object.assign(new Error('A catch-up replay can be at most 12 hours long'), { status: 400 });
    return { ch, start, end };
  }

  // Provider link for a stretch of the archive. Credentials are only ever resolved server-side.
  archiveUrl(ch, start, end) {
    const s = this.cfg.get().source;
    const minutes = Math.max(1, Math.ceil((end - start) / 60000));
    const tz = (this.mem && this.mem.tz) || 'UTC';
    return `${this._base()}/timeshift/${encodeURIComponent(s.username)}/${encodeURIComponent(s.password)}/${minutes}/${timeshiftStamp(start, tz)}/${encodeURIComponent(ch.id)}.ts`;
  }

  // The provider's own list of past programmes for one channel, with what it says is archived.
  async archiveListing(id) {
    if (this.cfg.get().source.type !== 'xtream') return [];
    const j = await this._json('get_simple_data_table', `&stream_id=${encodeURIComponent(id)}`);
    return (j && j.epg_listings || []).map((e) => ({
      title: b64(e.title).trim(), desc: b64(e.description).trim(),
      start: Number(e.start_timestamp) * 1000, end: Number(e.stop_timestamp) * 1000,
      archived: String(e.has_archive) === '1',
    })).filter((e) => e.end > e.start);
  }

  // ---- VOD (movies) ----
  vodUrl(streamId, ext) {
    const s = this.cfg.get().source;
    return `${this._base()}/movie/${encodeURIComponent(s.username)}/${encodeURIComponent(s.password)}/${encodeURIComponent(streamId)}.${ext}`;
  }

  async epg(id) {
    const s = this.cfg.get().source;
    if (s.type !== 'xtream') return [];
    try {
      const j = await this._json('get_short_epg', `&stream_id=${encodeURIComponent(id)}&limit=4`);
      return (j.epg_listings || []).map((e) => ({
        title: b64(e.title), desc: b64(e.description),
        start: Number(e.start_timestamp) * 1000, end: Number(e.stop_timestamp) * 1000,
      }));
    } catch { return []; }
  }
}

module.exports = { Sources, parseM3U, timeshiftStamp };
