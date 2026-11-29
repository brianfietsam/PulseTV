/* LuxxeTV web app ↔ server pairing and sign-in, without the Firebase SDK's Firestore (REST only).
   Pure logic with injected dependencies, so the end-to-end test runs this exact file in Node.
   See server/remote.js for the security model. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LuxxeCloud = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const GRANT_TTL = 4 * 60000;
  const OFFLINE_AFTER = 3 * 60000;   // the server heartbeats every minute

  function toValue(v) {
    if (v === null || v === undefined) return { nullValue: null };
    if (v instanceof Date) return { timestampValue: v.toISOString() };
    if (typeof v === 'boolean') return { booleanValue: v };
    if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
    if (typeof v === 'string') return { stringValue: v };
    if (Array.isArray(v)) return { arrayValue: v.length ? { values: v.map(toValue) } : {} };
    const fields = {};
    for (const [k, x] of Object.entries(v)) if (x !== undefined) fields[k] = toValue(x);
    return { mapValue: { fields } };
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
  function fromFields(f) { const o = {}; for (const [k, v] of Object.entries(f || {})) o[k] = fromValue(v); return o; }

  const normCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

  class CloudError extends Error { constructor(msg, status) { super(msg); this.status = status; } }

  // deps: { projectId, user: { uid, email, name }, idToken(): Promise<string>, fetch, firestoreBase? }
  function create(deps) {
    const f = deps.fetch || fetch.bind(globalThis);
    const base = (deps.firestoreBase || 'https://firestore.googleapis.com').replace(/\/+$/, '');
    const docUrl = (p) => `${base}/v1/projects/${encodeURIComponent(deps.projectId)}/databases/(default)/documents/${p}`;
    const uid = () => deps.user.uid;

    async function fs(path, opts = {}) {
      const r = await f(docUrl(path) + (opts.qs || ''), {
        method: opts.method || 'GET',
        headers: { Authorization: 'Bearer ' + await deps.idToken(), 'Content-Type': 'application/json' },
        body: opts.body ? JSON.stringify(opts.body) : undefined,
      });
      if (r.status === 404) return null;
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new CloudError((j.error && j.error.message) || `LuxxeTV cloud replied ${r.status}`, r.status);
      return j;
    }
    const getDoc = async (p) => { try { const j = await fs(p); return j ? fromFields(j.fields) : null; } catch (e) { if (e.status === 403) return null; throw e; } };
    const setDoc = (p, data, mask) => fs(p, {
      method: 'PATCH', body: { fields: toValue(data).mapValue.fields },
      qs: mask ? '?' + mask.map((m) => 'updateMask.fieldPaths=' + encodeURIComponent(m)).join('&') : '',
    });

    async function serverCall(url, path, body) {
      let r;
      try {
        r = await f(url.replace(/\/+$/, '') + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
      } catch (e) { throw new CloudError('Cannot reach the server. Is it on and connected to the internet?', 0); }
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new CloudError(j.error || `The server replied ${r.status}`, r.status);
      return j;
    }

    // Proves to the server (through Firestore, which only this user can write) that this user is asking.
    async function grant(url, expectServerId) {
      const ch = await serverCall(url, '/api/remote/challenge');
      if (expectServerId && ch.serverId !== expectServerId) throw new CloudError('A different server answers at this address', 409);
      await setDoc(`users/${uid()}/grants/${ch.serverId}`, {
        nonce: ch.nonce, expiresAt: new Date(Date.now() + GRANT_TTL),
        email: deps.user.email || '', name: deps.user.name || '',
      });
      return ch;
    }

    async function myServerIds() {
      const u = await getDoc(`users/${uid()}`);
      return (u && Array.isArray(u.servers)) ? u.servers.filter((s) => typeof s === 'string') : [];
    }
    async function saveServerIds(ids) {
      await setDoc(`users/${uid()}`, { servers: [...new Set(ids)], email: deps.user.email || '', updatedAt: new Date() }, ['servers', 'email', 'updatedAt']);
    }

    return {
      normCode,
      // Servers this account paired with. Entries the server no longer lists you on come back as removed.
      async listServers() {
        const ids = await myServerIds();
        const out = await Promise.all(ids.map(async (id) => {
          const d = await getDoc(`servers/${id}`);
          if (!d) return { id, removed: true };
          const online = d.online !== false && !!d.url && Date.now() - (d.lastSeen || 0) < OFFLINE_AFTER;
          return { id, name: d.name || 'LuxxeTV server', url: d.url || '', version: d.version || '', lastSeen: d.lastSeen || 0,
            online, tunnel: d.tunnel || {}, updateAvailable: d.updateAvailable || '', recording: d.recording || 0,
            member: Array.isArray(d.members) && d.members.includes(uid()) };
        }));
        return out;
      },
      async lookupCode(code) {
        const c = normCode(code);
        if (c.length !== 8) throw new CloudError('A pairing code has 8 letters and numbers', 400);
        const p = await getDoc(`pairing/${c}`);
        if (!p || !(p.expiresAt > Date.now())) throw new CloudError('That code is not valid or has expired. Make a new one on the server', 404);
        if (!p.url) throw new CloudError('The server has no internet address yet. Check remote access on the server', 503);
        return { code: c, serverId: p.serverId, url: p.url, name: p.name || '' };
      },
      async pair(code) {
        const p = await this.lookupCode(code);
        const ch = await grant(p.url, p.serverId);
        const r = await serverCall(p.url, '/api/remote/pair', { uid: uid(), nonce: ch.nonce, code: p.code });
        await saveServerIds([...(await myServerIds()), p.serverId]);
        return { server: { id: p.serverId, name: ch.name || p.name, url: p.url }, token: r.token, expiresAt: r.expiresAt, member: r.member };
      },
      async session(server) {
        if (!server.url) throw new CloudError('This server is offline', 503);
        const ch = await grant(server.url, server.id);
        const r = await serverCall(server.url, '/api/remote/session', { uid: uid(), nonce: ch.nonce });
        return { token: r.token, expiresAt: r.expiresAt, member: r.member };
      },
      async forget(serverId) { await saveServerIds((await myServerIds()).filter((s) => s !== serverId)); },
    };
  }

  return { create, normCode, toValue, fromFields, CloudError, OFFLINE_AFTER };
}));
