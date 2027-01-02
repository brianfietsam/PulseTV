'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

// Default media folders. A PC that recorded before a rename keeps its folders: Videos/PulseTV
// (2.4.0 to 2.6.x) or Videos/LuxxeTV (before 2.4.0).
const videos = path.join(os.homedir(), 'Videos');
const mediaDir = (name) => {
  for (const old of ['PulseTV', 'LuxxeTV']) {
    const legacy = path.join(videos, name.replace('PrimeTV', old));
    try { if (fs.statSync(legacy).isDirectory()) return legacy; } catch { /* none */ }
  }
  return path.join(videos, name);
};

const DEFAULTS = {
  source: { type: 'xtream', server: '', username: '', password: '', m3uUrl: '' },
  recordDir: mediaDir('PrimeTV'),
  downloadDir: mediaDir('PrimeTV Downloads'),
  tvDir: '',                 // TV show downloads; blank = <downloadDir>/TV Shows
  kidsMovieDir: '',          // movies saved as "kids"; blank = <downloadDir>/Kids Movies
  kidsTvDir: '',             // shows saved as "kids"; blank = <downloadDir>/Kids TV Shows
  tvSeasonFolders: true,     // TV Shows/Show/Season 01/...
  tvNaming: 'standard',      // standard "Show - S01E02 - Title" | short "Show - S01E02" | episode "S01E02 - Title"
  tvMonitor: 'all',          // default for newly monitored shows (see server/shows.js)
  tvNewSeasons: 'all',       // all | none: monitor seasons the provider adds later
  tvSpecials: false,         // monitor season 0 (specials)
  tvCheckHours: 3,           // how often monitored shows are checked for new episodes
  tvUnmonitorDeleted: true,  // an episode you delete is not downloaded again
  tvSize: '',                // file size of new TV episodes: '' (as for movies: shrinkGB) | original | high | medium | small (server/shrink.js)
  shrinkGB: 0,               // re-encode downloads larger than this many GB down to about that size (0 = keep original)
  tmdbKey: '',               // themoviedb.org API key (v3) or read access token (v4): release lists + box-office sorting
  tmdbBase: '',              // blank = https://api.themoviedb.org/3 (override for testing)
  recordQuality: 'balanced', // small | balanced | high | copy
  liveQuality: '720p',       // 480p | 720p | 1080p | copy
  encoder: 'libx264',        // libx264 | h264_nvenc | h264_qsv | h264_amf
  ffmpegPath: '',
  commSkip: 'off',           // off | cut (remove commercials after recording, needs comskip)
  comskipPath: '',
  port: 8484,
  listenAll: true,
  webUsername: '',           // optional; when set, sign-in asks for it too
  webPassword: '',
  padBeforeMin: 1,
  padAfterMin: 2,
  maxLiveSessions: 2,
  hiddenCategories: [],
  hiddenMovieCategories: [], // VOD categories left out of the movies page
  hiddenSeriesCategories: [],// ...and of the tv shows page and discovery
  vodRegion: 'us',           // movies & tv shows from: us (United States only) | english (+ UK, CA, AU, NZ, IE) | all
  vodMainstream: 'mainstream',// mainstream (well-known titles, needs TMDB) | hits (only the biggest) | all
  releaseFilter: 'studios',  // coming to theaters / in theaters / streaming soon: studios (big studios) | known (+ smaller US studios) | all
  parental: { enabled: false, level: 'older', blockUnrated: true, relockHours: 4, pinSalt: '', pinHash: '', epoch: 1 },
  favorites: [],
  epgUrl: '',                // optional XMLTV override; blank = auto
  tmdbRegion: 'US',          // country used for theatrical / streaming release dates
  movieDir: '',              // watchlist downloads; blank = <downloadDir>/Movies
  movieCheckHours: 3,        // how often to look for watched movies on the provider
  userAgent: 'VLC/3.0.20 LibVLC/3.0.20',
  sessionSecret: '',
};

// Folders for downloads marked "kids", shared by the download queue and the movie watchlist.
const KIDS_MOVIES = 'Kids Movies', KIDS_TV = 'Kids TV Shows';
const kidsMovieDir = (c) => (c.kidsMovieDir || '').trim() || path.join(c.downloadDir, KIDS_MOVIES);
const kidsTvDir = (c) => (c.kidsTvDir || '').trim() || path.join(c.downloadDir, KIDS_TV);

class Config {
  constructor(dataDir) {
    this.dataDir = dataDir;
    fs.mkdirSync(dataDir, { recursive: true });
    this.file = path.join(dataDir, 'config.json');
    let saved = {};
    try { saved = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { /* first run */ }
    this.data = { ...DEFAULTS, ...saved, source: { ...DEFAULTS.source, ...(saved.source || {}) } };
    if (!this.data.sessionSecret) {
      this.data.sessionSecret = crypto.randomBytes(32).toString('hex');
      this.save();
    }
  }
  get() { return this.data; }
  update(patch) {
    const next = { ...this.data, ...patch };
    if (patch.source) next.source = { ...this.data.source, ...patch.source };
    next.sessionSecret = this.data.sessionSecret; // never client-controlled
    next.port = Math.max(1, Math.min(65535, parseInt(next.port, 10) || 8484));
    this.data = next;
    this.save();
    return this.data;
  }
  save() {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);
  }
}

module.exports = { Config, DEFAULTS, KIDS_MOVIES, KIDS_TV, kidsMovieDir, kidsTvDir };
