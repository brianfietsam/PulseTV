'use strict';
require('./env');   // PRIMETV_* settings (PULSETV_* and LUXXETV_* still accepted)
// Cloud link: lets the PrimeTV web app on Firebase Hosting find and control this server.
//
// Firestore is only a directory. Trust is decided here, on the server:
//   servers/{serverId}             written by this server (its anonymous Firebase identity): name,
//                                  current tunnel URL, version, last seen, member uids.
//   pairing/{CODE}                 short-lived; lets a signed-in user turn a pairing code into the
//                                  server's address.
//   users/{uid}/grants/{serverId}  written only by that user, readable only by that user and by
//                                  this server. Proves "uid wants to talk to serverId now" without
//                                  ever sending the user's Firebase ID token to the server, so a
//                                  rogue server cannot replay it against yours.
//
// Session flow: web app asks this server for a nonce -> writes the nonce into its grant doc ->
// sends {uid, nonce} here -> the server reads the grant with its own identity, checks the nonce and
// that uid is a member, and returns a signed session token used as a Bearer token / ?t= on media.
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { Identity, Firestore } = require('./firebase');

const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';   // no 0/O, 1/I/L
const CODE_TTL = 15 * 60000;
const NONCE_TTL = 5 * 60000;
const SESSION_TTL = 24 * 3600000;
const HEARTBEAT = 60000;
const ROLES = ['admin', 'viewer'];
const UID_RE = /^[A-Za-z0-9_-]{1,128}$/;

const b64u = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const normCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const eq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

function newCode() {
  const bytes = crypto.randomBytes(8);
  return [...bytes].map((b) => CODE_CHARS[b % CODE_CHARS.length]).join('');
}

// Firebase answers with bare codes; turn the ones a server owner can fix into instructions.
function explainCloudError(e) {
  const m = String((e && e.message) || e || '');
  const fc = 'Firebase console';
  if (/ADMIN_ONLY_OPERATION|OPERATION_NOT_ALLOWED/.test(m)) return `Anonymous sign-in is turned off for this Firebase project. In the ${fc} open Authentication → Sign-in method, enable Anonymous, then press "check again".`;
  if (/API key not valid|API_KEY_INVALID|INVALID_API_KEY/i.test(m)) return 'The Firebase API key of the web app was rejected. Check the web app address, and the API key restrictions in Google Cloud → APIs & Services → Credentials.';
  if (/identitytoolkit|Identity Toolkit API has not been used|SERVICE_DISABLED/i.test(m)) return `Firebase Authentication is not set up for this project. In the ${fc} open Authentication → Get started, then press "check again".`;
  if (/The database \(default\) does not exist|database.*not.*exist/i.test(m)) return `There is no Firestore database yet. In the ${fc} open Firestore Database → Create database, then press "check again".`;
  if (/Missing or insufficient permissions|PERMISSION_DENIED/i.test(m)) return 'Firestore refused the server. The security rules are probably not deployed yet: run the Release PrimeTV workflow, then press "check again".';
  if (/timed out|fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET/i.test(m)) return `Cannot reach Firebase (${m}). Check this PC's internet connection.`;
  return m;
}

class Remote {
  constructor({ cfg, dataDir, tunnel, info, isBusyInfo, log, defaultWebsite }) {
    this.cfg = cfg; this.tunnel = tunnel; this.info = info || (() => ({}));
    this.defaultWebsite = defaultWebsite || (() => '');
    this.isBusyInfo = isBusyInfo || (() => ({}));
    this.log = log || ((...a) => console.log('[cloud]', ...a));
    this.file = path.join(dataDir, 'remote.json');
    try { this.data = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { this.data = {}; }
    if (!Array.isArray(this.data.members)) this.data.members = [];
    this.nonces = new Map();
    this.failures = new Map();
    this.pairing = null;            // { code, role, expiresAt, attempts }
    this.st = { state: 'off', error: '', lastSync: 0 };
    this.timer = null; this.syncing = null; this.dirty = false;
    this.tunnel.on('url', () => this.syncSoon());
  }

  save() {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  settings() { return this.cfg.get().remote || {}; }
  website() {
    let w = String(this.settings().website || process.env.PRIMETV_WEBSITE || this.defaultWebsite() || '').trim().replace(/\/+$/, '');
    if (w && !/^https?:\/\//i.test(w)) w = 'https://' + w;
    return w;
  }
  serverId() { return this.identity ? this.identity.uid : (this.data.identity && this.data.identity.uid) || ''; }
  name() { return String(this.settings().serverName || '').trim() || os.hostname(); }
  members() { return this.data.members.map((m) => ({ ...m })); }
  member(uid) { return this.data.members.find((m) => m.uid === uid) || null; }

  status() {
    const p = this.pairing && this.pairing.expiresAt > Date.now() ? { code: this.pairing.code.replace(/^(.{4})/, '$1-'), role: this.pairing.role, expiresAt: this.pairing.expiresAt } : null;
    return {
      state: this.st.state, error: this.st.error, lastSync: this.st.lastSync,
      website: this.website(), projectId: this.data.projectId || '', serverId: this.serverId(), name: this.name(),
      members: this.members(), pairing: p,
    };
  }

  // ---- lifecycle ----
  async start() {
    this.stopped = false;
    clearInterval(this.timer);
    this.timer = setInterval(() => this.sync().catch(() => {}), HEARTBEAT);
    this.timer.unref();
    await this.sync().catch(() => {});
  }

  async stop({ goOffline = true } = {}) {
    this.stopped = true;
    clearInterval(this.timer); clearTimeout(this.soon);
    if (goOffline && this.store && this.serverId()) {
      // Mark offline right away so the web app doesn't wait for the heartbeat to go stale.
      await this.store.set(`servers/${this.serverId()}`, this._doc({ online: false })).catch(() => {});
    }
  }

  async restart() { await this.stop({ goOffline: false }); this.identity = null; this.store = null; await this.start(); }

  syncSoon() { clearTimeout(this.soon); this.soon = setTimeout(() => this.sync().catch(() => {}), 500); }

  async _connect() {
    const website = this.website();
    if (!website) throw Object.assign(new Error('No website configured: set the PrimeTV web app address under remote access'), { off: true });
    if (this.store && this.connectedTo === website) return;
    let conf = null;
    try {
      const r = await fetch(`${website}/__/firebase/init.json`, { headers: { 'Cache-Control': 'no-cache' } });
      if (r.ok) conf = await r.json();
    } catch { /* offline: use the cached config */ }
    if (conf && conf.apiKey && conf.projectId) {
      if (this.data.projectId && this.data.projectId !== conf.projectId) {
        // A different Firebase project is a different directory: start with a fresh identity there.
        this.log(`website moved to Firebase project ${conf.projectId}; registering again`);
        this.data.identity = null; this.data.members = [];
      }
      this.data.apiKey = conf.apiKey; this.data.projectId = conf.projectId; this.data.website = website;
      this.save();
    } else if (!(this.data.apiKey && this.data.projectId && this.data.website === website)) {
      throw new Error(`Could not read the Firebase settings from ${website}`);
    }
    this.identity = new Identity({
      apiKey: this.data.apiKey, saved: this.data.identity,
      onChange: (id) => { this.data.identity = id; this.save(); },
    });
    this.store = new Firestore({ projectId: this.data.projectId, identity: this.identity });
    try { await this.identity.token(); }   // the uid (= server id) is needed before any document path is built
    catch (e) { this.identity = null; this.store = null; throw e; }
    this.connectedTo = website;
  }

  _doc(extra = {}) {
    const i = this.info();
    const busy = this.isBusyInfo();
    const t = this.tunnel.status();
    return {
      name: this.name(), url: this.tunnel.url(), version: i.version || '', commit: i.commit || '',
      platform: `${process.platform}-${process.arch}`, lastSeen: new Date(), online: true,
      members: this.data.members.map((m) => m.uid),
      tunnel: { provider: t.provider, state: t.state, error: t.error || '' },
      recording: busy.recording || 0, updateAvailable: (i.update && i.update.available && i.update.latest) || '',
      ...extra,
    };
  }

  async sync() {
    if (this.syncing) { this.dirty = true; return this.syncing; }
    this.syncing = (async () => {
      do {
        this.dirty = false;
        try {
          if (this.stopped) return;
          await this._connect();
          await this.store.set(`servers/${this.serverId()}`, this._doc());
          if (this.pairing && this.pairing.expiresAt > Date.now()) await this._writePairing();
          else if (this.pairing) await this._clearPairing();
          this.st = { state: 'online', error: '', lastSync: Date.now() };
        } catch (e) {
          this.st = { ...this.st, state: e.off ? 'off' : 'error', error: e.off ? e.message : explainCloudError(e), code: e.code || '' };
          if (!e.off) this.log('sync failed:', e.message);
        }
      } while (this.dirty && !this.stopped);
    })();
    try { return await this.syncing; } finally { this.syncing = null; }
  }

  // ---- pairing ----
  async createPairing(role = 'admin') {
    if (!ROLES.includes(role)) role = 'admin';
    try { await this._connect(); }
    catch (e) { throw Object.assign(new Error(e.off ? e.message : explainCloudError(e)), { status: 503 }); }
    if (this.pairing) await this._clearPairing();
    this.pairing = { code: newCode(), role, expiresAt: Date.now() + CODE_TTL, attempts: 0 };
    await this._writePairing();
    await this.sync();
    if (this.st.state !== 'online') throw Object.assign(new Error(this.st.error || 'Not linked to PrimeTV cloud'), { status: 503 });
    return this.status().pairing;
  }
  async _writePairing() {
    const p = this.pairing;
    await this.store.set(`pairing/${p.code}`, { serverId: this.serverId(), url: this.tunnel.url(), name: this.name(), expiresAt: new Date(p.expiresAt) });
  }
  async _clearPairing() {
    const p = this.pairing; this.pairing = null;
    if (p && this.store) await this.store.delete(`pairing/${p.code}`).catch(() => {});
  }
  async cancelPairing() { await this._clearPairing(); }

  // ---- challenge / grant ----
  challenge() {
    if (!this.serverId() || !this.store) throw Object.assign(new Error('This server is not linked to PrimeTV cloud yet'), { status: 503 });
    const now = Date.now();
    for (const [k, v] of this.nonces) if (v < now) this.nonces.delete(k);
    // Bounded: drop the oldest instead of refusing, so a flood of challenges cannot lock real users out.
    while (this.nonces.size >= 1000) this.nonces.delete(this.nonces.keys().next().value);
    const nonce = b64u(crypto.randomBytes(24));
    this.nonces.set(nonce, now + NONCE_TTL);
    return { serverId: this.serverId(), nonce, expiresIn: NONCE_TTL / 1000, name: this.name() };
  }

  throttle(ip) {
    const f = this.failures.get(ip) || { n: 0, until: 0 };
    if (Date.now() < f.until) throw Object.assign(new Error('Too many attempts, wait a moment'), { status: 429 });
    return f;
  }
  fail(ip, f) { f.n++; if (f.n >= 5) f.until = Date.now() + Math.min(5 * 60000, 3000 * f.n); this.failures.set(ip, f); }

  async _verifyGrant(uid, nonce) {
    if (!UID_RE.test(String(uid || ''))) throw Object.assign(new Error('Bad request'), { status: 400 });
    const exp = this.nonces.get(String(nonce || ''));
    if (!exp || exp < Date.now()) throw Object.assign(new Error('Sign-in expired, try again'), { status: 401 });
    this.nonces.delete(nonce);   // single use
    await this._connect();
    const g = await this.store.get(`users/${uid}/grants/${this.serverId()}`);
    if (!g || !eq(g.nonce || '', nonce) || !(g.expiresAt > Date.now())) throw Object.assign(new Error('Could not confirm your account with PrimeTV cloud'), { status: 401 });
    return g;
  }

  async pair({ uid, nonce, code }, ip) {
    const f = this.throttle(ip);
    try {
      const p = this.pairing;
      const given = normCode(code);
      if (!p || p.expiresAt < Date.now()) throw Object.assign(new Error('This pairing code has expired. Make a new one on the server'), { status: 401 });
      if (!eq(given, p.code)) {
        if (++p.attempts >= 5) await this._clearPairing();   // stop guessing: the owner makes a new code
        throw Object.assign(new Error('Wrong pairing code'), { status: 401 });
      }
      const g = await this._verifyGrant(uid, nonce);
      const info = { email: String(g.email || '').slice(0, 200), name: String(g.name || '').slice(0, 200) };
      let m = this.member(uid);
      if (m) Object.assign(m, info, { role: m.role === 'admin' ? 'admin' : p.role });
      else { m = { uid, ...info, role: p.role, pairedAt: Date.now() }; this.data.members.push(m); }
      this.save();
      await this._clearPairing();
      this.failures.delete(ip);
      this.log(`paired ${info.email || info.name || uid} as ${m.role}`);
      await this.sync();
      return { member: { ...m }, ...this.issue(uid) };
    } catch (e) { if (e.status === 401) this.fail(ip, f); throw e; }
  }

  async session({ uid, nonce }, ip) {
    const f = this.throttle(ip);
    try {
      const g = await this._verifyGrant(uid, nonce);
      const m = this.member(uid);
      if (!m) throw Object.assign(new Error('Your account is not paired with this server'), { status: 403 });
      m.lastSeen = Date.now();
      if (g.email) m.email = String(g.email).slice(0, 200);
      if (g.name) m.name = String(g.name).slice(0, 200);
      this.save();
      this.failures.delete(ip);
      return { member: { ...m }, ...this.issue(uid) };
    } catch (e) { if (e.status === 401) this.fail(ip, f); throw e; }
  }

  async removeMember(uid) {
    const n = this.data.members.length;
    this.data.members = this.data.members.filter((m) => m.uid !== uid);
    if (this.data.members.length === n) return false;
    this.save();
    await this.sync();
    return true;
  }

  setRole(uid, role) {
    const m = this.member(uid);
    if (!m || !ROLES.includes(role)) return false;
    m.role = role; this.save();
    return true;
  }

  // ---- session tokens: stateless, signed with the config's session secret ----
  secret() { return this.cfg.get().sessionSecret; }
  sign(uid, exp) { return b64u(crypto.createHmac('sha256', this.secret()).update(`ltv-remote:${uid}.${exp}`).digest()); }
  issue(uid) {
    const exp = Date.now() + SESSION_TTL;
    return { token: `ltv1.${uid}.${exp}.${this.sign(uid, exp)}`, expiresAt: exp };
  }
  verify(token) {
    const m = /^ltv1\.([A-Za-z0-9_-]{1,128})\.(\d{10,16})\.([A-Za-z0-9_-]{43})$/.exec(String(token || ''));
    if (!m) return null;
    const [, uid, exp, sig] = m;
    if (+exp < Date.now() || !eq(sig, this.sign(uid, exp))) return null;
    const mem = this.member(uid);   // removing a member revokes their sessions at once
    return mem ? { kind: 'remote', uid, role: mem.role, email: mem.email || '' } : null;
  }
}

module.exports = { Remote, normCode, newCode, ROLES, explainCloudError };
