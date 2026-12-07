'use strict';
// Security rules for the PulseTV cloud directory (firebase/firestore.rules), against the real emulator.
const fs = require('fs');
const path = require('path');
const { initializeTestEnvironment, assertSucceeds, assertFails } = require('@firebase/rules-unit-testing');

const ok = (c, m) => { if (!c) { console.error('FAIL:', m); process.exitCode = 1; } else console.log('ok  -', m); };
const allowed = async (p, m) => { try { await assertSucceeds(p); ok(true, m); } catch (e) { ok(false, `${m} (${e.message})`); } };
const denied = async (p, m) => { try { await assertFails(p); ok(true, m); } catch (e) { ok(false, `${m} (was allowed)`); } };
const MIN = 60000;

(async () => {
  const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8189').split(':');
  const env = await initializeTestEnvironment({
    projectId: 'demo-pulsetv',
    firestore: { host, port: +port, rules: fs.readFileSync(path.join(__dirname, '..', 'firestore.rules'), 'utf8') },
  });
  const anon = (uid) => env.authenticatedContext(uid, { firebase: { sign_in_provider: 'anonymous' } }).firestore();
  const person = (uid) => env.authenticatedContext(uid, { firebase: { sign_in_provider: 'google.com' }, email: uid + '@example.com' }).firestore();
  const nobody = env.unauthenticatedContext().firestore();
  const S = anon('srvA'), T = anon('srvB'), alice = person('alice'), bob = person('bob');
  const serverDoc = (extra = {}) => ({ name: 'Den PC', url: 'https://calm-river.trycloudflare.com', version: '2.0.0', commit: 'abc1234', platform: 'win32-x64',
    lastSeen: new Date(), online: true, members: ['alice'], tunnel: { provider: 'cloudflare', state: 'online', error: '' }, recording: 0, updateAvailable: '', ...extra });

  // ---- servers ----
  await allowed(S.doc('servers/srvA').set(serverDoc()), 'a server writes its own directory entry');
  await denied(T.doc('servers/srvA').set(serverDoc({ url: 'https://evil.example' })), 'another server cannot overwrite it');
  await denied(alice.doc('servers/srvA').set(serverDoc()), 'a person cannot write a server entry');
  await denied(anon('alice').doc('servers/srvX').set(serverDoc()), 'a server cannot write an entry with another id');
  await denied(S.doc('servers/srvA').set(serverDoc({ url: 'http://insecure.example' })), 'server address must be https');
  await denied(S.doc('servers/srvA').set(serverDoc({ secret: 'x' })), 'unexpected fields refused');
  await denied(S.doc('servers/srvA').set(serverDoc({ members: Array.from({ length: 51 }, (_, i) => 'u' + i) })), 'member list size capped');
  await allowed(alice.doc('servers/srvA').get(), 'a member reads the entry');
  await denied(bob.doc('servers/srvA').get(), 'a non-member cannot read it');
  await denied(T.doc('servers/srvA').get(), 'another server cannot read it');
  await denied(nobody.doc('servers/srvA').get(), 'signed-out visitors cannot read it');
  await denied(alice.collection('servers').get(), 'servers cannot be listed');
  await denied(alice.collection('servers').where('members', 'array-contains', 'alice').get(), 'servers cannot be queried by member');

  // ---- pairing codes ----
  const code = (exp) => ({ serverId: 'srvA', url: 'https://calm-river.trycloudflare.com', name: 'Den PC', expiresAt: new Date(Date.now() + exp) });
  await allowed(S.doc('pairing/ABCD2345').set(code(15 * MIN)), 'a server publishes its pairing code');
  await denied(T.doc('pairing/ABCD2345').set({ ...code(15 * MIN), serverId: 'srvB' }), 'another server cannot hijack the code');
  await denied(T.doc('pairing/ABCD9999').set(code(15 * MIN)), 'a server cannot publish a code for another server');
  await denied(S.doc('pairing/abc').set(code(15 * MIN)), 'malformed code refused');
  await denied(S.doc('pairing/LONGLIFE').set(code(120 * MIN)), 'codes cannot live longer than 30 minutes');
  await denied(alice.doc('pairing/ALICE234').set({ ...code(15 * MIN), serverId: 'alice' }), 'a person cannot publish codes');
  await allowed(alice.doc('pairing/ABCD2345').get(), 'a signed-in person reads a valid code');
  await denied(nobody.doc('pairing/ABCD2345').get(), 'signed-out visitors cannot read codes');
  await allowed(anon('tv1').doc('pairing/ABCD2345').get(), 'a TV signed in with only a code (anonymous) reads a valid code');
  await denied(alice.collection('pairing').get(), 'codes cannot be listed');
  await env.withSecurityRulesDisabled((c) => c.firestore().doc('pairing/OLDCODE2').set(code(-MIN)));
  await denied(alice.doc('pairing/OLDCODE2').get(), 'expired code unreadable');
  await denied(T.doc('pairing/ABCD2345').delete(), 'another server cannot delete the code');
  await allowed(S.doc('pairing/ABCD2345').delete(), 'the server deletes its used code');

  // ---- accounts and grants ----
  await allowed(alice.doc('users/alice').set({ servers: ['srvA'], email: 'alice@example.com' }), 'a person writes their own account');
  await denied(bob.doc('users/alice').get(), "another person cannot read someone's account");
  await denied(bob.doc('users/alice').set({ servers: ['evil'] }), "another person cannot add servers to someone's account");
  await denied(S.doc('users/alice').get(), "a server cannot read someone's account");
  const grant = (exp = 4 * MIN) => ({ nonce: 'n0nce', expiresAt: new Date(Date.now() + exp), email: 'alice@example.com', name: 'alice' });
  await allowed(alice.doc('users/alice/grants/srvA').set(grant()), 'a person writes a grant for a server');
  await allowed(S.doc('users/alice/grants/srvA').get(), 'that server reads the grant');
  await denied(T.doc('users/alice/grants/srvA').get(), 'another server cannot read it (no replay to other servers)');
  await denied(bob.doc('users/alice/grants/srvA').set(grant()), "another person cannot forge someone's grant");
  await denied(S.doc('users/alice/grants/srvA').set(grant()), 'a server cannot forge a grant');
  await denied(alice.doc('users/alice/grants/srvA').set(grant(60 * MIN)), 'grants are short-lived');
  await denied(alice.doc('users/alice/grants/srvA').set({ ...grant(), role: 'admin' }), 'grants cannot carry extra fields');
  await denied(S.collection('users/alice/grants').get(), 'grants cannot be listed');

  // ---- a TV paired with only a code (anonymous account) ----
  const tv = anon('tv1');
  await allowed(tv.doc('users/tv1').set({ servers: ['srvA'], email: '' }), 'a TV keeps its own server list');
  await allowed(tv.doc('users/tv1/grants/srvA').set({ ...grant(), email: '', name: 'Living room TV' }), 'a TV writes a grant for a server');
  await allowed(S.doc('users/tv1/grants/srvA').get(), 'that server reads the TV grant');
  await denied(T.doc('users/tv1/grants/srvA').get(), 'another server cannot read the TV grant');
  await denied(tv.doc('users/alice/grants/srvA').set(grant()), "a TV cannot forge someone's grant");
  await denied(tv.doc('users/alice').get(), "a TV cannot read someone's account");
  await denied(tv.doc('users/tv1/grants/tv1').set(grant()), 'a grant cannot name its own account as the server');
  await denied(tv.doc('servers/srvA').get(), 'a TV that the server does not list cannot read its entry');
  await allowed(S.doc('servers/srvA').set(serverDoc({ members: ['alice', 'tv1'] })), 'the server lists the TV after pairing');
  await allowed(tv.doc('servers/srvA').get(), 'a paired TV reads the entry');
  await denied(tv.doc('servers/srvA').set(serverDoc({ url: 'https://evil.example' })), 'a TV cannot change the server entry');
  await denied(tv.doc('pairing/TVCODE23').set({ ...code(15 * MIN), serverId: 'srvA' }), 'a TV cannot publish codes for a server');
  await denied(tv.collection('pairing').get(), 'a TV cannot list codes');

  await env.cleanup();
  console.log(process.exitCode ? 'FAILED' : 'ALL PASSED');
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error(e); process.exit(1); });
