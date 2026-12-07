'use strict';
// A tiny stand-in for the Firebase services PulseTV uses, for the end-to-end tests:
//   website:   /__/firebase/init.json, /downloads/server/latest.yml
//   identity:  /v1/accounts:signUp (anonymous)     token: /v1/token (refresh)
//   firestore: /v1/projects/<p>/databases/(default)/documents/<path>  GET / PATCH / DELETE
// Firestore access is checked with the same rules as firebase/firestore.rules (simplified to what the
// app uses), so a flow that only works because the mock is lax would still fail here.
const http = require('http');
const crypto = require('crypto');

const PROJECT = 'pulse-test';

function startMockFirebase(port = 0) {
  const docs = new Map();             // path -> { fields, updateTime }
  const tokens = new Map();           // idToken -> { uid, provider }
  const refresh = new Map();          // refreshToken -> uid
  const state = { latestYml: '', calls: [] };

  const person = (uid) => { const t = `mock-id-${uid}-${crypto.randomBytes(4).toString('hex')}`; tokens.set(t, { uid, provider: 'google.com' }); return t; };
  const anonToken = (uid) => { const t = `mock-id-${uid}-${crypto.randomBytes(4).toString('hex')}`; tokens.set(t, { uid, provider: 'anonymous' }); return t; };
  const val = (f) => {
    if (!f) return undefined;
    if ('stringValue' in f) return f.stringValue;
    if ('timestampValue' in f) return Date.parse(f.timestampValue);
    if ('arrayValue' in f) return (f.arrayValue.values || []).map(val);
    if ('integerValue' in f) return +f.integerValue;
    if ('booleanValue' in f) return f.booleanValue;
    return undefined;
  };
  const data = (p) => { const d = docs.get(p); return d ? Object.fromEntries(Object.entries(d.fields).map(([k, v]) => [k, val(v)])) : null; };

  // returns true when allowed; mirrors firebase/firestore.rules
  function allowed(op, p, who, incoming) {
    if (!who) return false;
    const anon = who.provider === 'anonymous', client = true, uid = who.uid;   // client: a person or a TV paired with a code
    const seg = p.split('/');
    const cur = data(p);
    const next = incoming ? Object.fromEntries(Object.entries(incoming).map(([k, v]) => [k, val(v)])) : null;
    if (seg[0] === 'servers' && seg.length === 2) {
      if (op === 'get') return (anon && uid === seg[1]) || (client && !!cur && (cur.members || []).includes(uid));
      if (op === 'write') return anon && uid === seg[1] && Array.isArray(next.members) && typeof next.lastSeen === 'number' && (next.url === '' || /^https?:\/\//.test(next.url));
      if (op === 'delete') return anon && uid === seg[1];
    }
    if (seg[0] === 'pairing' && seg.length === 2) {
      if (op === 'get') return client && !!cur && cur.expiresAt > Date.now();
      if (op === 'write') return anon && /^[A-Z0-9]{8}$/.test(seg[1]) && next.serverId === uid && next.expiresAt < Date.now() + 30 * 60000 && (!cur || cur.serverId === uid);
      if (op === 'delete') return anon && !!cur && cur.serverId === uid;
    }
    if (seg[0] === 'users' && seg.length === 2) return client && uid === seg[1];
    if (seg[0] === 'users' && seg[2] === 'grants' && seg.length === 4) {
      if (op === 'get') return (client && uid === seg[1]) || (anon && uid === seg[3]);
      if (op === 'write') return client && uid === seg[1] && seg[3] !== uid && typeof next.nonce === 'string' && next.expiresAt < Date.now() + 10 * 60000;
      if (op === 'delete') return client && uid === seg[1];
    }
    return false;
  }

  const send = (res, status, body, type = 'application/json') => {
    res.writeHead(status, { 'Content-Type': type, 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, PATCH, DELETE, POST' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
  const denied = (res) => { if (process.env.MOCK_FB_DEBUG) console.log('[mock-fb] denied', state.calls[state.calls.length - 1]); return send(res, 403, { error: { code: 403, message: 'Missing or insufficient permissions.', status: 'PERMISSION_DENIED' } }); };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      state.calls.push(`${req.method} ${url.pathname}`);
      if (req.method === 'OPTIONS') return send(res, 204, '');
      if (url.pathname === '/__/firebase/init.json') return send(res, 200, { apiKey: 'mock-key', projectId: PROJECT, authDomain: `${PROJECT}.firebaseapp.com` });
      if (url.pathname === '/downloads/server/latest.yml') return state.latestYml ? send(res, 200, state.latestYml, 'text/yaml') : send(res, 404, 'not found', 'text/plain');
      if (url.pathname === '/v1/accounts:signUp' && req.method === 'POST') {
        if (url.searchParams.get('key') !== 'mock-key') return send(res, 400, { error: { message: 'API key not valid' } });
        // what Firebase answers while Authentication → Sign-in method → Anonymous is off
        if (state.anonDisabled) return send(res, 400, { error: { code: 400, message: 'ADMIN_ONLY_OPERATION', errors: [{ message: 'ADMIN_ONLY_OPERATION', domain: 'global', reason: 'invalid' }] } });
        const uid = 'srv' + crypto.randomBytes(6).toString('hex');
        const rt = 'rt-' + crypto.randomBytes(8).toString('hex'); refresh.set(rt, uid);
        return send(res, 200, { idToken: anonToken(uid), refreshToken: rt, localId: uid, expiresIn: '3600' });
      }
      if (url.pathname === '/v1/token' && req.method === 'POST') {
        const rt = new URLSearchParams(body).get('refresh_token');
        const uid = refresh.get(rt);
        if (!uid) return send(res, 400, { error: { message: 'INVALID_REFRESH_TOKEN' } });
        return send(res, 200, { id_token: anonToken(uid), refresh_token: rt, expires_in: '3600', user_id: uid });
      }
      const m = new RegExp(`^/v1/projects/${PROJECT}/databases/\\(default\\)/documents/(.+)$`).exec(decodeURIComponent(url.pathname));
      if (m) {
        const p = m[1];
        const who = tokens.get(String(req.headers.authorization || '').replace(/^Bearer /, ''));
        if (req.method === 'GET') {
          if (!allowed('get', p, who)) return denied(res);
          const d = docs.get(p);
          return d ? send(res, 200, { name: p, fields: d.fields, updateTime: d.updateTime }) : send(res, 404, { error: { code: 404, message: 'not found', status: 'NOT_FOUND' } });
        }
        if (req.method === 'PATCH') {
          const j = JSON.parse(body || '{}');
          const mask = url.searchParams.getAll('updateMask.fieldPaths');
          const fields = mask.length ? { ...((docs.get(p) || {}).fields || {}), ...Object.fromEntries(mask.map((k) => [k, (j.fields || {})[k]]).filter(([, v]) => v)) } : (j.fields || {});
          if (!allowed('write', p, who, fields)) return denied(res);
          docs.set(p, { fields, updateTime: new Date().toISOString() });
          return send(res, 200, { name: p, fields });
        }
        if (req.method === 'DELETE') {
          if (!docs.has(p)) return send(res, 200, {});
          if (!allowed('delete', p, who)) return denied(res);
          docs.delete(p);
          return send(res, 200, {});
        }
      }
      send(res, 404, { error: { message: 'no route ' + url.pathname } });
    });
  });

  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => {
    const base = `http://127.0.0.1:${server.address().port}`;
    resolve({ base, projectId: PROJECT, docs, data, state, personToken: person, deviceToken: anonToken, close: () => server.close() });
  }));
}

module.exports = { startMockFirebase };
