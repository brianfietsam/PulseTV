'use strict';
// What the movies and tv shows pages may show.
//  - region: where a category or title comes from (United States, another English-speaking country, elsewhere),
//    read from the provider's naming ("FR - ...", "|IN| ...", "HINDI MOVIES") and, once known, TMDB's countries.
//  - mainstream: how well known a title is (TMDB vote count).
//  - parental controls: US certifications (MPAA, TV Parental Guidelines) on Netflix-style maturity levels,
//    enforced on the server for every device that has not been unlocked with the PIN.
const crypto = require('crypto');

/* ---------------- region ---------------- */

const US_TAGS = new Set(['US', 'USA', 'AMERICA', 'AMERICAN', 'EN', 'ENG', 'ENGLISH']);
const ENGLISH_TAGS = new Set(['UK', 'GB', 'CA', 'CAN', 'AU', 'AUS', 'NZ', 'IE', 'IRL']);
// Country and language codes providers put in front of non-American categories and titles.
const FOREIGN_TAGS = new Set(('AF AL AM AO AR AT AZ BA BD BE BG BH BR BY CH CL CN CO CR CU CY CZ DE DK DO DZ EC EE EG ES ET '
  + 'FI FR GE GH GR GT HK HN HR HU ID IL IN IQ IR IS IT JO JP KE KR KU KW KZ LB LT LU LV LY MA MD MK MT MX MY NG NI NL NO NP '
  + 'OM PA PE PH PK PL PR PS PT PY QA RO RS RU SA SD SE SG SI SK SN SO SV SY TH TN TR TW TZ UA UG UY UZ VE VN YE YU ZA '
  + 'ALB ARA ARB ESP FRA GER DEU ITA POR NED POL RUS TUR IND PAK KOR JAP JPN CHN LAT LATAM EXYU VOSTFR VOST').split(' '));
const FOREIGN_WORDS = new RegExp('\\b(?:' + [
  'arabic', 'arab', 'french', 'fran[cç]ais', 'german', 'deutsch', 'italian', 'italiano', 'spanish', 'espa[nñ]ol', 'castellano', 'latino', 'latina',
  'portugu[eê]se?', 'brasil', 'brazil(?:ian)?', 'dutch', 'nederlands?', 'flemish', 'polish', 'polska', 'russian', 'turkish', 't[uü]rk[cç]e',
  'hindi', 'tamil', 'telugu', 'malayalam', 'kannada', 'punjabi', 'bengali', 'bangla', 'marathi', 'gujarati', 'urdu', 'pakistani?', 'persian', 'farsi',
  'iranian', 'afghan', 'kurdish', 'kurdi', 'armenian', 'georgian', 'azeri', 'korean', 'k-?drama', 'japanese', 'anime', 'chinese', 'mandarin', 'cantonese',
  'c-?drama', 'taiwanese', 'thai', 'vietnamese', 'filipino', 'tagalog', 'pinoy', 'indonesian?', 'malaysian', 'malay', 'greek', 'swedish', 'svensk',
  'norwegian', 'norsk', 'danish', 'dansk', 'finnish', 'suomi', 'icelandic', 'czech', 'slovak', 'hungarian', 'magyar', 'romanian', 'bulgarian',
  'serbian', 'croatian', 'bosnian', 'slovenian', 'albanian', 'shqip', 'macedonian', 'ex-?yu', 'balkan', 'ukrainian', 'hebrew', 'israeli',
  'afrique', 'nollywood', 'bollywood', 'tollywood', 'kollywood', 'lollywood', 'somali', 'ethiopian', 'amharic', 'swahili',
  'mexican', 'mexico', 'colombian', 'argentin[ae]', 'chilean', 'peruvian', 'venezuelan', 'qu[eé]b[eé]cois', 'quebec',
  'turkey', 'india', 'indian', 'korea', 'japan', 'china', 'france', 'germany', 'italy', 'spain', 'portugal', 'russia', 'poland', 'greece',
  'africa', 'nordic', 'scandinavian?', 'asian?', 'arabia', 'maghreb', 'dubbed', 'doblad[ao]', 'subtitulad[ao]', 'vostfr', 'multi-?audio',
].join('|') + ')\\b', 'i');
const ENGLISH_WORDS = /\b(?:british|britain|england|scottish|irish|ireland|canad(?:a|ian)|australian?|kiwi|new zealand)\b/i;
// Studio and network names that mark a category as American when nothing else says otherwise.
const US_WORDS = /\b(?:usa|american|english|netflix|hbo|hulu|disney|apple ?tv|amazon|prime video|paramount|peacock|showtime|starz|amc|marvel|pixar|dreamworks|hallmark|lifetime|cbs|nbc|abc|fox|the cw|tbs|tnt|bet|nickelodeon|cartoon network|hollywood)\b/i;

const REGIONS = ['us', 'english', 'all'];
const rank = { us: 0, unknown: 0, english: 1, foreign: 2 };

// Short upper-case segments between separators: "|FR|", "[DE]", "EN - ", "Movies - IT", "IN: ".
function tagsOf(name, leadingOnly) {
  const s = String(name || '');
  if (leadingOnly) {
    const out = [];
    let rest = s;
    for (let i = 0; i < 4; i++) {
      const m = /^\s*(?:[|[(]\s*([^|\])]{1,14}?)\s*[|\])]|([A-Za-z]{2,6}(?:[-+][A-Za-z]{2,6})?)(?:\s*[:|•»]|\s+-\s|-\s+))\s*/.exec(rest);
      if (!m) break;
      out.push((m[1] || m[2]).trim());
      rest = rest.slice(m[0].length);
    }
    return out;
  }
  return s.split(/[|\-:•»/[\]()]+/).map((x) => x.trim()).filter((x) => /^[A-Z]{2,6}(?:[-+][A-Z]{2,6})?$/.test(x) || /^[A-Z]{2,6}\s+[A-Z]{2,6}$/.test(x));
}

function regionOfTags(tags) {
  let r = 'unknown';
  for (const raw of tags) {
    for (const t of String(raw).toUpperCase().split(/[-+\s]+/)) {
      if (FOREIGN_TAGS.has(t)) return 'foreign';
      if (ENGLISH_TAGS.has(t)) r = 'english';
      else if (US_TAGS.has(t) && r === 'unknown') r = 'us';
    }
    if (FOREIGN_WORDS.test(raw)) return 'foreign';
  }
  return r;
}

// Codes that are also English words: they only count when a separator sets them off ("IN | ...", "Movies - IT").
const WORDISH = new Set(['IN', 'IS', 'IT', 'NO', 'AM', 'BE', 'AT', 'ME', 'TO', 'OR', 'DO', 'SO', 'GO', 'ON', 'AN', 'AS', 'BY', 'OF', 'UP', 'ID', 'CO', 'PE', 'MY', 'HI']);

// A provider category name -> 'us' | 'english' | 'foreign' | 'unknown'.
function categoryRegion(name) {
  const s = String(name || '');
  const words = s.split(/[^A-Za-z]+/).filter(Boolean);
  // An all-caps code first or last: "UK Drama", "Movies DE" (not "IN CINEMAS").
  const edge = [words[0], words[words.length - 1]].filter((w) => w && /^[A-Z]{2,4}$/.test(w) && !WORDISH.has(w));
  const tagged = regionOfTags([...tagsOf(s, false), ...edge]);
  if (tagged === 'foreign' || FOREIGN_WORDS.test(s)) return 'foreign';
  if (tagged === 'english' || ENGLISH_WORDS.test(s)) return 'english';
  if (tagged === 'us' || US_WORDS.test(s)) return 'us';
  return 'unknown';
}

// A provider title -> region from its leading tags only ("FR - Le Film"); words inside a title say nothing.
function titleRegion(name) {
  const tags = tagsOf(name, true);
  if (!tags.length) return 'unknown';
  let r = 'unknown';
  for (const t of tags) {
    for (const p of t.toUpperCase().split(/[-+\s]+/)) {
      if (FOREIGN_TAGS.has(p)) return 'foreign';
      if (ENGLISH_TAGS.has(p)) r = 'english';
      else if (US_TAGS.has(p) && r === 'unknown') r = 'us';
    }
  }
  return r;
}

const ENGLISH_CC = new Set(['GB', 'CA', 'AU', 'NZ', 'IE']);
// TMDB countries / original language -> region.
function metaRegion(m) {
  if (!m) return 'unknown';
  const cc = m.cc || [];
  if (cc.includes('US')) return 'us';
  if (cc.some((c) => ENGLISH_CC.has(c))) return 'english';
  if (cc.length) return 'foreign';
  if (m.lang && m.lang !== 'en') return 'foreign';
  return 'unknown';
}

function regionAllowed(region, mode) {
  if (mode === 'all') return true;
  const max = mode === 'english' ? rank.english : rank.us;
  return (rank[region] ?? 0) <= max;
}

/* ---------------- mainstream ---------------- */

const MAINSTREAM = { all: null, mainstream: { movies: 300, series: 150 }, hits: { movies: 3000, series: 1000 } };
const minVotes = (mode, kind) => (MAINSTREAM[mode] ? MAINSTREAM[mode][kind === 'series' ? 'series' : 'movies'] : 0);
// In "well-known titles" mode a show also counts when it is on a US network, cable or streaming channel now,
// or was in the last two years, however few TMDB votes it has (news, talk, daytime and reality shows rarely get votes).
const RECENT_TV = 2 * 365 * 86400000;
function onUsTv(m, now = Date.now()) {
  if (!m || !Array.isArray(m.net) || !m.net.length) return false;
  if (m.live) return true;
  const t = Date.parse(m.air || '');
  return Number.isFinite(t) && now - t <= RECENT_TV;
}

/* ---------------- parental controls ---------------- */

const LEVELS = [
  { id: 'little', label: 'Little kids', ratings: 'G, TV-Y, TV-G' },
  { id: 'older', label: 'Older kids', ratings: 'up to PG, TV-Y7, TV-PG' },
  { id: 'teens', label: 'Teens', ratings: 'up to PG-13, TV-14' },
  { id: 'adults', label: 'Adults', ratings: 'up to R, NC-17, TV-MA' },
];
const LEVEL_INDEX = Object.fromEntries(LEVELS.map((l, i) => [l.id, i]));
const CERT_LEVEL = {
  G: 0, 'TV-Y': 0, 'TV-G': 0,
  PG: 1, 'TV-Y7': 1, 'TV-Y7-FV': 1, 'TV-PG': 1,
  'PG-13': 2, 'TV-14': 2,
  R: 3, 'NC-17': 3, 'TV-MA': 3,
};
const certLevel = (c) => { const k = String(c || '').trim().toUpperCase(); return k in CERT_LEVEL ? CERT_LEVEL[k] : null; };
// Categories that are never shown while parental controls are on ("Adult Swim" is a cartoon block, not adult content).
const ADULT = /(?:\bxxx\b|\badult(?:s)?\b(?!\s*swim)|(?:^|[^\d])18\s*\+|\+\s*18\b|\bporn|\berotic|\bplayboy\b|\bhustler\b|\bbrazzers\b|\bnsfw\b)/i;
const isAdultName = (name) => ADULT.test(String(name || ''));

const PIN = /^\d{4,8}$/;
const DEFAULT_PARENTAL = { enabled: false, level: 'older', blockUnrated: true, relockHours: 4, pinSalt: '', pinHash: '', epoch: 1 };

function hashPin(pin, salt) { return crypto.scryptSync(String(pin), salt, 32).toString('hex'); }

class Curator {
  constructor({ cfg, meta }) {
    this.cfg = cfg; this.meta = meta;
    this.catCache = new Map(); this.adultCache = new Map();
    this.fails = { n: 0, until: 0 };
  }

  /* ---- settings ---- */
  region() { const r = this.cfg.get().vodRegion; return REGIONS.includes(r) ? r : 'us'; }
  mainstream() { const m = this.cfg.get().vodMainstream; return m in MAINSTREAM ? m : 'mainstream'; }
  parental() { return { ...DEFAULT_PARENTAL, ...(this.cfg.get().parental || {}) }; }

  // Public view of the parental settings (never the PIN).
  parentalPublic(req) {
    const p = this.parental();
    return { enabled: !!p.enabled, level: p.level, blockUnrated: !!p.blockUnrated, relockHours: p.relockHours, pinSet: !!p.pinHash,
      locked: this.locked(req), levels: LEVELS, ratingsKnown: this.meta.enabled() };
  }

  /* ---- unlock tokens: "<expiry>.<hmac>", tied to the PIN epoch so changing the PIN or "lock every device" voids them ---- */
  _sign(exp, epoch) { return crypto.createHmac('sha256', this.cfg.get().sessionSecret).update(`parental-unlock:${exp}:${epoch}`).digest('base64url'); }
  tokenOk(tok) {
    const m = /^(\d{10,14})\.([\w-]{20,})$/.exec(String(tok || ''));
    if (!m || +m[1] < Date.now()) return false;
    const want = Buffer.from(this._sign(m[1], this.parental().epoch)), got = Buffer.from(m[2]);
    return want.length === got.length && crypto.timingSafeEqual(want, got);
  }
  // X-Pulse-Unlock, or X-Luxxe-Unlock from web apps built before the PulseTV rename.
  tokenOf(req) { return String(req.headers['x-pulse-unlock'] || req.headers['x-luxxe-unlock'] || (typeof req.query.pu === 'string' ? req.query.pu : '')); }
  // Restrictions apply to a request unless parental controls are off or the device unlocked them with the PIN.
  locked(req) { const p = this.parental(); return !!p.enabled && !this.tokenOk(this.tokenOf(req)); }

  checkPin(pin) {
    const p = this.parental();
    if (!p.pinHash) return true;
    if (Date.now() < this.fails.until) {
      const e = new Error(`Too many wrong PINs. Try again in ${Math.ceil((this.fails.until - Date.now()) / 60000)} min.`); e.status = 429; throw e;
    }
    const ok = PIN.test(String(pin || '')) && crypto.timingSafeEqual(Buffer.from(hashPin(pin, p.pinSalt), 'hex'), Buffer.from(p.pinHash, 'hex'));
    if (ok) { this.fails = { n: 0, until: 0 }; return true; }
    this.fails.n++;
    if (this.fails.n >= 5) this.fails.until = Date.now() + Math.min(60, 2 ** (this.fails.n - 5)) * 60000;   // 1, 2, 4 ... 60 min
    return false;
  }

  unlock(pin) {
    const p = this.parental();
    if (!p.enabled) return { token: '', expiresAt: 0 };
    if (!p.pinHash) { const e = new Error('No PIN set yet. An admin sets one in Settings → parental controls.'); e.status = 400; throw e; }
    if (!this.checkPin(pin)) { const e = new Error('Wrong PIN'); e.status = 403; throw e; }
    const exp = Date.now() + Math.max(0.25, Math.min(24, +p.relockHours || 4)) * 3600000;
    return { token: `${exp}.${this._sign(exp, p.epoch)}`, expiresAt: exp };
  }

  // Admin change. Needs the current PIN once one is set, so a paired kid's device cannot just switch it off.
  update(body = {}) {
    const p = this.parental();
    if (p.pinHash && !this.checkPin(body.pin)) { const e = new Error(Date.now() < this.fails.until ? 'Too many wrong PINs, try again later' : 'Wrong PIN'); e.status = 403; throw e; }
    const next = { ...p };
    if (body.enabled !== undefined) next.enabled = !!body.enabled;
    if (body.level !== undefined) next.level = body.level in LEVEL_INDEX ? body.level : 'older';
    if (body.blockUnrated !== undefined) next.blockUnrated = !!body.blockUnrated;
    if (body.relockHours !== undefined) next.relockHours = Math.max(0.25, Math.min(24, +body.relockHours || 4));
    if (body.newPin !== undefined && body.newPin !== '') {
      if (!PIN.test(String(body.newPin))) { const e = new Error('The PIN must be 4 to 8 digits'); e.status = 400; throw e; }
      next.pinSalt = crypto.randomBytes(16).toString('hex');
      next.pinHash = hashPin(body.newPin, next.pinSalt);
      next.epoch = (p.epoch || 1) + 1;
    }
    if (body.lockAll) next.epoch = (next.epoch || 1) + 1;
    if (next.enabled && !next.pinHash) { const e = new Error('Choose a PIN to turn parental controls on'); e.status = 400; throw e; }
    this.cfg.update({ parental: next });
    return next;
  }

  // Forgotten PIN: only from the server PC itself (see the route).
  reset() { const p = this.parental(); this.fails = { n: 0, until: 0 }; this.cfg.update({ parental: { ...DEFAULT_PARENTAL, epoch: (p.epoch || 1) + 1 } }); }

  /* ---- verdicts ---- */
  catRegion(name) {
    let r = this.catCache.get(name);
    if (!r) { r = categoryRegion(name); if (this.catCache.size > 20000) this.catCache.clear(); this.catCache.set(name, r); }
    return r;
  }

  // In a category the provider marks as adult ("18+ | ..."). These can outnumber the real movies, are unknown to TMDB
  // and share titles with well-known films, so they only appear when that category is picked by name.
  isAdult(item) {
    let a = this.adultCache.get(item.cat);
    if (a === undefined) { if (this.adultCache.size > 20000) this.adultCache.clear(); this.adultCache.set(item.cat, a = isAdultName(item.cat)); }
    return a;
  }

  // Is a whole category shown? Region and (when locked) adult categories.
  catAllowed(name, locked) {
    if (locked && isAdultName(name)) return false;
    return regionAllowed(this.catRegion(name), this.region());
  }

  // What the provider's own naming already rules out (category, leading title tags, adult names).
  prefilter(item, locked) {
    if (!this.catAllowed(item.cat, locked)) return false;
    if (locked && isAdultName(item.name)) return false;
    if (item._tr === undefined) item._tr = titleRegion(item.name);
    return regionAllowed(item._tr, this.region());
  }

  // One provider title: 'ok' | 'no' | 'pending' (TMDB facts still being looked up).
  // m: TMDB facts (object), null (TMDB does not know it) or undefined (not looked up yet).
  // picked: the user chose this title's category from the list.
  // search: the user typed this title's name. The mainstream filter and TMDB's countries only shape what is
  // offered while browsing, so they never hide a title found by name (a TMDB search can also pick another
  // country's show of the same name, e.g. the Australian "60 Minutes"). Hidden and foreign-named categories,
  // foreign title tags and parental controls still apply.
  verdict(kind, item, locked, m = this.meta.get(kind, item), { search = false, picked = false } = {}) {
    if (!this.prefilter(item, locked)) return 'no';
    if (this.isAdult(item)) return picked ? 'ok' : 'no';   // locked devices never get this far
    const region = search ? 'all' : this.region();
    const tmdb = this.meta.enabled();
    const votes = tmdb && !search ? minVotes(this.mainstream(), kind) : 0;
    const p = locked ? this.parental() : null;
    if (m === undefined) {
      if (votes || (p && tmdb)) return 'pending';
      if (p && p.blockUnrated) return 'no';   // no way to know the rating without TMDB
      return 'ok';
    }
    if (m && !regionAllowed(metaRegion(m), region)) return 'no';
    if (votes && (!m || (m.votes || 0) < votes) && !(kind === 'series' && this.mainstream() === 'mainstream' && onUsTv(m))) return 'no';
    if (p) {
      if (m && m.adult) return 'no';
      const lv = certLevel(m && m.cert);
      if (lv === null) return p.blockUnrated ? 'no' : 'ok';
      if (lv > (LEVEL_INDEX[p.level] ?? 1)) return 'no';
    }
    return 'ok';
  }

  // Same, looking the title up first when needed (opening or playing one title).
  async check(kind, item, locked) {
    let v = this.verdict(kind, item, locked);
    if (v === 'pending') { await this.meta.lookupNow(kind, item).catch(() => {}); v = this.verdict(kind, item, locked); }
    return v;
  }

  // A bare US certification (TMDB release lists) against this device's parental controls.
  certAllowed(cert, locked) {
    if (!locked) return true;
    const p = this.parental(), lv = certLevel(cert);
    if (lv === null) return !p.blockUnrated;
    return lv <= (LEVEL_INDEX[p.level] ?? 1);
  }

  // Only parental controls block opening or playing a title directly; region and mainstream just shape the lists.
  async playable(kind, item, locked) {
    if (!locked) return true;
    const p = this.parental();
    if (isAdultName(item.cat) || isAdultName(item.name)) return false;
    let m = this.meta.get(kind, item);
    if (m === undefined && this.meta.enabled()) { await this.meta.lookupNow(kind, item).catch(() => {}); m = this.meta.get(kind, item); }
    if (m && m.adult) return false;
    const lv = certLevel(m && m.cert);
    if (lv === null) return !p.blockUnrated;
    return lv <= (LEVEL_INDEX[p.level] ?? 1);
  }
}

module.exports = {
  Curator, categoryRegion, titleRegion, metaRegion, regionAllowed, certLevel, isAdultName, minVotes, onUsTv,
  LEVELS, REGIONS, MAINSTREAM, DEFAULT_PARENTAL,
};
