'use strict';
require('./env');   // PRIMETV_* settings (PULSETV_* and LUXXETV_* still accepted)
// Minimal Firebase REST client for the server: an anonymous identity (the server's own account) and
// Firestore documents. No SDK: the server only needs a handful of calls, and plain REST keeps the
// installer small and lets the end-to-end test point everything at a local mock.

const ENDPOINTS = () => ({
  identity: process.env.PRIMETV_IDENTITY_BASE || 'https://identitytoolkit.googleapis.com',
  token: process.env.PRIMETV_SECURETOKEN_BASE || 'https://securetoken.googleapis.com',
  firestore: process.env.PRIMETV_FIRESTORE_BASE || 'https://firestore.googleapis.com',
});

// ---- Firestore typed-value codec ----
function toValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (v instanceof Date) return { timestampValue: v.toISOString() };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === 'string') return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: v.length ? { values: v.map(toValue) } : {} };
  if (typeof v === 'object') return { mapValue: { fields: toFields(v) } };
  throw new Error('Unsupported Firestore value: ' + typeof v);
}
function toFields(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = toValue(v);
  return out;
}
function fromValue(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return v.booleanValue;
  if ('timestampValue' in v) return Date.parse(v.timestampValue);
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fromValue);
  if ('mapValue' in v) return fromFields(v.mapValue.fields || {});
  return null;
}
function fromFields(fields = {}) {
  const out = {};
  for (const [k, v] of Object.entries(fields)) out[k] = fromValue(v);
  return out;
}

class FirebaseError extends Error {
  constructor(message, status, code) { super(message); this.status = status; this.code = code; }
}

async function call(url, opts, timeoutMs = 15000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetch(url, { ...opts, signal: ac.signal });
    const text = await r.text();
    let j = {};
    try { j = text ? JSON.parse(text) : {}; } catch { /* not JSON */ }
    if (!r.ok) {
      const e = j.error || {};
      const msg = typeof e === 'string' ? e : e.message || `HTTP ${r.status}`;
      throw new FirebaseError(msg, r.status, e.status || msg);
    }
    return j;
  } catch (e) {
    if (e.name === 'AbortError') throw new FirebaseError('Firebase request timed out', 0, 'TIMEOUT');
    throw e;
  } finally { clearTimeout(t); }
}

// The server's own identity: a Firebase anonymous account. Its uid is the server id, which the
// Firestore rules use to let only this server write its own directory entry.
class Identity {
  constructor({ apiKey, saved, onChange }) {
    this.apiKey = apiKey;
    this.uid = saved && saved.uid;
    this.refreshToken = saved && saved.refreshToken;
    this.idToken = null; this.expiresAt = 0;
    this.onChange = onChange || (() => {});
  }
  async signIn() {
    const j = await call(`${ENDPOINTS().identity}/v1/accounts:signUp?key=${encodeURIComponent(this.apiKey)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ returnSecureToken: true }),
    });
    this.uid = j.localId; this.refreshToken = j.refreshToken;
    this.idToken = j.idToken; this.expiresAt = Date.now() + (+j.expiresIn || 3600) * 1000;
    this.onChange({ uid: this.uid, refreshToken: this.refreshToken });
  }
  async refresh() {
    const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: this.refreshToken }).toString();
    const j = await call(`${ENDPOINTS().token}/v1/token?key=${encodeURIComponent(this.apiKey)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body,
    });
    this.idToken = j.id_token; this.expiresAt = Date.now() + (+j.expires_in || 3600) * 1000;
    if (j.user_id && j.user_id !== this.uid) this.uid = j.user_id;
    if (j.refresh_token && j.refresh_token !== this.refreshToken) {
      this.refreshToken = j.refresh_token;
      this.onChange({ uid: this.uid, refreshToken: this.refreshToken });
    }
  }
  async token() {
    if (this.idToken && Date.now() < this.expiresAt - 120000) return this.idToken;
    if (!this.refreshToken) { await this.signIn(); return this.idToken; }
    try { await this.refresh(); }
    catch (e) {
      // A revoked or deleted account: start over with a fresh identity (the server is then re-paired).
      if (e.status === 400 || e.status === 401 || e.status === 403) await this.signIn(); else throw e;
    }
    return this.idToken;
  }
}

class Firestore {
  constructor({ projectId, identity }) {
    this.projectId = projectId; this.identity = identity;
  }
  url(path) { return `${ENDPOINTS().firestore}/v1/projects/${encodeURIComponent(this.projectId)}/databases/(default)/documents/${path}`; }
  async headers() { return { Authorization: 'Bearer ' + await this.identity.token(), 'Content-Type': 'application/json' }; }
  async get(path) {
    try {
      const j = await call(this.url(path), { headers: await this.headers() });
      return { ...fromFields(j.fields), _updateTime: Date.parse(j.updateTime) || 0 };
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  }
  // Creates or replaces the whole document.
  async set(path, data) {
    await call(this.url(path), { method: 'PATCH', headers: await this.headers(), body: JSON.stringify({ fields: toFields(data) }) });
  }
  async delete(path) {
    try { await call(this.url(path), { method: 'DELETE', headers: await this.headers() }); }
    catch (e) { if (e.status !== 404) throw e; }
  }
}

module.exports = { Identity, Firestore, FirebaseError, toFields, fromFields, toValue, fromValue };
