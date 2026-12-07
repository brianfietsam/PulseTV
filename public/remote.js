'use strict';
/* Where the API lives and how to sign in.
   - local mode (page served by the LuxxeTV server itself): same origin, cookie / LAN auth, as before.
   - cloud mode (page served by Firebase Hosting): sign in with Firebase Auth, pick or pair a server,
     then talk to that server's tunnel address with a Bearer session token (and ?t= on media URLs). */
const Remote = (() => {
  const cloud = window.LUXXE_MODE === 'cloud';
  const SDK = 'https://www.gstatic.com/firebasejs/10.14.1';
  const q = (s) => document.querySelector(s);
  const store = {
    get(k) { try { return JSON.parse(localStorage.getItem('ltv.' + k)); } catch { return null; } },
    set(k, v) { try { if (v == null) localStorage.removeItem('ltv.' + k); else localStorage.setItem('ltv.' + k, JSON.stringify(v)); } catch { /* private mode */ } },
  };

  const R = {
    cloud, base: '', token: '', server: null, role: null, user: null, core: null,
    url(p) { return R.base + p; },
    headers() { return R.token ? { Authorization: 'Bearer ' + R.token } : {}; },
    // Media elements and download links cannot send headers: the session token goes in the URL.
    media(p) { if (!cloud || !p || !p.startsWith('/')) return p; return R.base + p + (p.includes('?') ? '&' : '?') + 't=' + encodeURIComponent(R.token); },
  };

  // ---------------- local mode ----------------
  async function readyLocal() {
    const a = await fetch('/api/auth').then((r) => r.json()).catch(() => ({ ok: false }));
    R.role = a.role || null;
    if (!a.ok) { showLogin(a); return false; }
    return true;
  }

  // ---------------- cloud mode ----------------
  let fb = null;        // { auth, A (auth module), conf }
  let resolveReady = null;

  const screen = (name) => {
    q('#cloud').hidden = !name;
    for (const s of ['clLoading', 'clSignin', 'clServers', 'clPair']) q('#' + s).hidden = s !== name;
    msg('');
  };
  const msg = (t, good) => { const m = q('#clMsg'); m.textContent = t || ''; m.className = good ? 'muted' : 'err'; };
  const busy = (btn, on) => { if (btn) btn.disabled = on; };

  async function loadFirebase() {
    if (fb) return fb;
    const conf = await fetch('/__/firebase/init.json').then((r) => { if (!r.ok) throw new Error(); return r.json(); })
      .catch(() => { throw new Error('This page is not connected to LuxxeTV cloud (Firebase settings missing).'); });
    const [{ initializeApp }, A] = await Promise.all([import(`${SDK}/firebase-app.js`), import(`${SDK}/firebase-auth.js`)]);
    const app = initializeApp(conf);
    const auth = A.getAuth(app);
    fb = { auth, A, conf };
    return fb;
  }

  // A TV signed in with only a pairing code is an anonymous Firebase account: the server lists it by device name.
  const tvMode = () => typeof TvMode !== 'undefined' && TvMode.on;
  const who = (u) => (u.isAnonymous ? `this TV (${tvMode() ? TvMode.deviceName() : 'no account'})` : u.email || u.displayName || 'signed in');

  function makeCore(user) {
    R.user = { uid: user.uid, email: user.email || '', name: user.displayName || (user.isAnonymous && tvMode() ? TvMode.deviceName() : ''), anonymous: !!user.isAnonymous };
    R.core = LuxxeCloud.create({
      projectId: fb.conf.projectId, user: R.user, idToken: () => user.getIdToken(),
      firestoreBase: window.LUXXE_FIRESTORE_BASE,
    });
  }

  async function useServer(s, sess) {
    R.server = s; R.base = s.url.replace(/\/+$/, ''); R.token = sess.token;
    R.role = (sess.member && sess.member.role) || null;
    store.set('server', s.id);
    store.set('sess.' + s.id, { token: sess.token, expiresAt: sess.expiresAt, url: s.url, role: R.role });
  }

  async function connect(s) {
    msg('Connecting to ' + s.name + '…', true);
    const cached = store.get('sess.' + s.id);
    if (cached && cached.url === s.url && cached.expiresAt > Date.now() + 60000) {
      const a = await fetch(s.url + '/api/auth', { headers: { Authorization: 'Bearer ' + cached.token } }).then((r) => r.json()).catch(() => null);
      if (a && a.ok) { await useServer(s, { token: cached.token, expiresAt: cached.expiresAt, member: { role: a.role } }); return true; }
    }
    const sess = await R.core.session(s);
    await useServer(s, sess);
    return true;
  }

  async function finish() {
    screen(null);
    paintAccount();
    if (resolveReady) { const r = resolveReady; resolveReady = null; r(true); }
  }

  async function showServers(auto) {
    screen('clLoading');
    let list;
    try { list = await R.core.listServers(); }
    catch (e) { screen('clServers'); q('#clList').replaceChildren(); msg(e.message); return; }
    const usable = list.filter((s) => !s.removed);
    if (!usable.length) return showPair();
    const last = store.get('server');
    const pick = usable.find((s) => s.id === last && s.online) || (usable.length === 1 && usable[0].online ? usable[0] : null);
    if (auto && pick) {
      try { await connect(pick); return finish(); } catch (e) { msg(e.message); }
    }
    screen('clServers');
    const ago = (t) => { if (!t) return 'never'; const m = Math.round((Date.now() - t) / 60000); return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : m < 1440 ? Math.round(m / 60) + ' h ago' : Math.round(m / 1440) + ' days ago'; };
    q('#clList').replaceChildren(...list.map((s) => {
      const b = document.createElement('div'); b.className = 'item';
      const t = document.createElement('div'); t.className = 't';
      const n = document.createElement('b'); n.textContent = s.removed ? 'Removed server' : s.name;
      const d = document.createElement('div'); d.className = 'muted';
      d.textContent = s.removed ? 'This server no longer lists you. Ask its owner for a new pairing code.'
        : `${s.online ? 'online' : 'offline · last seen ' + ago(s.lastSeen)}${s.version ? ' · v' + s.version : ''}${s.recording ? ' · recording ' + s.recording : ''}${s.updateAvailable ? ' · update ' + s.updateAvailable + ' pending' : ''}${s.online || !s.tunnel.error ? '' : ' · ' + s.tunnel.error}`;
      t.append(n, d); b.append(t);
      if (!s.removed) {
        const go = document.createElement('button'); go.type = 'button'; go.className = 'solid'; go.textContent = s.online ? 'open' : 'try';
        go.onclick = async () => { busy(go, true); try { await connect(s); await finish(); } catch (e) { msg(e.message); } finally { busy(go, false); } };
        b.append(go);
      }
      const rm = document.createElement('button'); rm.type = 'button'; rm.textContent = 'forget';
      rm.onclick = async () => { if (!confirm(`Remove ${s.removed ? 'this server' : s.name} from your list? You can pair it again later.`)) return; await R.core.forget(s.id).catch((e) => msg(e.message)); store.set('sess.' + s.id, null); showServers(false); };
      b.append(rm);
      return b;
    }));
  }

  async function paintDownload() {
    const box = q('#clDownload');
    try {
      const y = await fetch('/downloads/server/latest.yml', { cache: 'no-cache' }).then((r) => (r.ok ? r.text() : ''));
      const v = (/^version:\s*(\S+)/m.exec(y) || [])[1], p = (/^path:\s*(.+?)\s*$/m.exec(y) || [])[1];
      if (v && p) {
        const a = document.createElement('a'); a.className = 'btn solid'; a.href = '/downloads/server/' + encodeURIComponent(p.replace(/^['"]|['"]$/g, ''));
        a.textContent = `download LuxxeTV Server ${v} for Windows`;
        box.replaceChildren(a);
        return;
      }
    } catch { /* fall through */ }
    box.textContent = 'The server installer has not been published on this site yet.';
  }

  function showPair() {
    screen('clPair');
    q('#clCode').value = '';
    q('#clBack').hidden = false;
    paintDownload();
    q('#clCode').focus();
  }

  async function onPair(e) {
    e.preventDefault();
    const btn = q('#clPairForm button.solid');
    busy(btn, true); msg('Pairing…', true);
    try {
      const r = await R.core.pair(q('#clCode').value);
      await useServer({ id: r.server.id, name: r.server.name, url: r.server.url }, r);
      await finish();
    } catch (err) { msg(err.message); } finally { busy(btn, false); }
  }

  async function readyCloud() {
    screen('clLoading');
    try { await loadFirebase(); } catch (e) { screen('clSignin'); msg(e.message); return new Promise(() => {}); }
    const { auth, A } = fb;
    const done = new Promise((r) => { resolveReady = r; });
    // Google refuses to sign in inside an app's WebView, so the TV app offers a pairing code instead.
    if (tvMode()) {
      q('#clGoogle').hidden = true;
      q('#clTv').hidden = false;
      q('#clDevice').onclick = async () => {
        msg('Getting ready…', true);
        try { await A.signInAnonymously(auth); } catch (e) { msg(nice(e)); }
      };
    }
    q('#clGoogle').onclick = async () => {
      msg('');
      const provider = new A.GoogleAuthProvider();
      try { await A.signInWithPopup(auth, provider); }
      catch (e) {
        if (/popup-blocked|operation-not-supported/.test(e.code || '')) await A.signInWithRedirect(auth, provider).catch((x) => msg(nice(x)));
        else if (!/popup-closed|cancelled-popup/.test(e.code || '')) msg(nice(e));
      }
    };
    q('#clEmailForm').onsubmit = async (e) => {
      e.preventDefault();
      const email = q('#clEmail').value.trim(), pw = q('#clPw').value;
      const create = e.submitter && e.submitter.id === 'clCreate';
      try { await (create ? A.createUserWithEmailAndPassword(auth, email, pw) : A.signInWithEmailAndPassword(auth, email, pw)); }
      catch (err) { msg(nice(err)); }
    };
    q('#clReset').onclick = async () => {
      const email = q('#clEmail').value.trim();
      if (!email) return msg('Enter your email address first');
      try { await A.sendPasswordResetEmail(auth, email); msg('Check your email for a reset link.', true); } catch (err) { msg(nice(err)); }
    };
    q('#clPairForm').onsubmit = onPair;
    q('#clAddServer').onclick = showPair;
    q('#clBack').onclick = () => showServers(false);
    for (const b of document.querySelectorAll('.clSignOut')) b.onclick = () => R.signOut();
    A.getRedirectResult(auth).catch((e) => msg(nice(e)));
    let first = true;
    A.onAuthStateChanged(auth, async (user) => {
      if (!user) { R.user = null; screen('clSignin'); return; }
      makeCore(user);
      q('#clWho').textContent = who(user);
      const was = first; first = false;
      if (!resolveReady && !was) return;          // already in the app (token refresh)
      await showServers(true);
    });
    return done;
  }

  const nice = (e) => {
    const c = String((e && e.code) || '');
    return ({
      'auth/invalid-credential': 'Wrong email or password', 'auth/wrong-password': 'Wrong email or password', 'auth/user-not-found': 'No account with that email: choose “create account”',
      'auth/email-already-in-use': 'That email already has an account: sign in instead', 'auth/weak-password': 'Use a password with at least 6 characters',
      'auth/invalid-email': 'That email address is not valid', 'auth/network-request-failed': 'No internet connection', 'auth/too-many-requests': 'Too many attempts, wait a moment',
      'auth/operation-not-allowed': 'This sign-in method is turned off for this site (Firebase console → Authentication)',
      'auth/admin-restricted-operation': 'Signing in with only a pairing code is turned off for this site (Firebase console → Authentication → Anonymous)',
      'auth/unauthorized-domain': 'This address is not authorised for sign-in (Firebase console → Authentication → Settings → Authorised domains)',
    })[c] || (e && e.message) || String(e);
  };

  function paintAccount() {
    const box = q('#account');
    if (!box) return;
    box.hidden = !cloud;
    if (!cloud) return;
    q('#acWho').textContent = R.user && R.user.anonymous ? `Signed in as ${who({ isAnonymous: true })}, with a pairing code`
      : `Signed in as ${R.user ? R.user.email || R.user.name || R.user.uid : '?'}`;
    q('#acServer').textContent = R.server ? `Server: ${R.server.name} (${R.role || 'member'}) · ${R.server.url}` : '';
  }

  R.ready = () => (cloud ? readyCloud() : readyLocal());

  // A 401 from the server: the session expired or was revoked. Try once to open a new one.
  let reauthing = null;
  R.reauth = async () => {
    if (!cloud) return false;
    if (reauthing) return reauthing;
    reauthing = (async () => {
      if (!R.server || !R.core) return false;
      store.set('sess.' + R.server.id, null);
      try {
        // The tunnel address may have changed (quick tunnels get a new one on every restart).
        const fresh = (await R.core.listServers()).find((s) => s.id === R.server.id);
        if (!fresh || fresh.removed) throw new Error('removed');
        await connect(fresh);
        return true;
      } catch {
        R.token = '';
        q('#cloud').hidden = false;
        await showServers(false);
        msg('Lost the connection to ' + R.server.name + '. Pick a server to continue.');
        return false;
      }
    })();
    try { return await reauthing; } finally { reauthing = null; }
  };
  R.switchServer = () => { if (!cloud) return; R.token = ''; store.set('server', null); location.reload(); };
  R.signOut = async () => {
    if (!cloud || !fb) return;
    if (R.user && R.user.anonymous && !confirm('Sign out this TV? It will need a new pairing code from the PC to connect again.')) return;
    for (const k of Object.keys(localStorage)) if (k.startsWith('ltv.sess.') || k === 'ltv.server') localStorage.removeItem(k);
    await fb.A.signOut(fb.auth).catch(() => {});
    location.reload();
  };
  R.paintAccount = paintAccount;
  return R;
})();
