'use strict';
// Where each viewer left off in a movie or episode, stored on the PC so every device resumes at the same spot.
// Keys are "e-<episodeId>" or "m-<movieId>"; an entry is { pos, dur, at, watched } and, for episodes, the show (s)
// and a short label ("S1E2") so the tv shows home can offer "continue watching". off: taken out of continue watching.
const fs = require('fs');
const path = require('path');

const KEY = /^[em]-\d{1,12}$/;
const MAX = 5000;          // keep the newest entries; old ones fall off
const WATCHED = 0.92;      // counted as watched past this share of the running time (credits)

class Progress {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'progress.json');
    try { this.data = JSON.parse(fs.readFileSync(this.file, 'utf8')) || {}; } catch { this.data = {}; }
    this.dirty = false;
    this.timer = setInterval(() => this.flush(), 5000);
    this.timer.unref();
  }

  static valid(key) { return KEY.test(String(key)); }

  get(keys) {
    const out = {};
    for (const k of keys) if (this.data[k]) out[k] = this.data[k];
    return out;
  }

  set(key, { pos, dur, watched, show, label } = {}) {
    if (!Progress.valid(key)) throw new Error('Bad key');
    const prev = this.data[key] || {};
    const p = Math.max(0, +pos || 0), d = Math.max(0, +dur || 0) || prev.dur || 0;
    const e = { pos: p, dur: d, at: Date.now(), watched: watched !== undefined ? !!watched : !!prev.watched || (d > 0 && p / d >= WATCHED) };
    if (watched === false) e.pos = 0;
    const s = /^\d{1,12}$/.test(String(show || '')) ? String(show) : prev.s;
    if (s && key.startsWith('e-')) { e.s = s; e.label = typeof label === 'string' ? label.slice(0, 120) : prev.label || ''; }
    this.data[key] = e;
    this.dirty = true;
    this._trim();
    return e;
  }

  // Take a movie, or every unfinished episode of a show, out of continue watching. The position is kept, so it can
  // still be resumed from its own page; watching it again brings it back.
  dismiss(kind, id) {
    id = String(id);
    const keys = kind === 'series' ? Object.keys(this.data).filter((k) => k.startsWith('e-') && this.data[k].s === id) : ['m-' + id];
    let n = 0;
    for (const k of keys) { const e = this.data[k]; if (e && !e.watched && !e.off) { e.off = true; n++; } }
    if (n) this.dirty = true;
    return n;
  }

  // A download was replaced by another copy of the movie: what you were watching continues with that one.
  move(from, to) {
    const e = this.data[from];
    if (!e || from === to) return;
    if (!this.data[to] || this.data[to].at < e.at) this.data[to] = e;
    delete this.data[from];
    this.dirty = true;
  }

  clear(key) { if (this.data[key]) { delete this.data[key]; this.dirty = true; } }

  _trim() {
    const keys = Object.keys(this.data);
    if (keys.length <= MAX) return;
    keys.sort((a, b) => this.data[a].at - this.data[b].at).slice(0, keys.length - MAX).forEach((k) => delete this.data[k]);
  }

  flush() {
    if (!this.dirty) return;
    this.dirty = false;
    try {
      fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.data));
      fs.renameSync(this.file + '.tmp', this.file);
    } catch (e) { console.error('Could not save watch progress:', e.message); this.dirty = true; }
  }

  shutdown() { clearInterval(this.timer); this.flush(); }
}

module.exports = { Progress };
