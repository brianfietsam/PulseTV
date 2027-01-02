'use strict';
/* PrimeTV web UI: category rail + time-ruled guide + player. No build step. */

const $ = (s, r = document) => r.querySelector(s);
const el = (tag, props = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    // aria-*/data-* are attributes, not properties: Object.assign would silently drop them for screen readers.
    if (/^(aria|data)-/.test(k)) { if (v != null && v !== false) e.setAttribute(k, v === true ? 'true' : String(v)); else if (k.startsWith('aria-') && v === false) e.setAttribute(k, 'false'); }
    else e[k] = v;
  }
  kids.flat().forEach((k) => { if (k != null) e.append(k); });
  return e;
};
const fmtSize = (b) => (b > 1e9 ? (b / 1e9).toFixed(2) + ' GB' : (b / 1e6).toFixed(0) + ' MB');
const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).toLowerCase();
const dayLabel = (ms) => new Date(ms).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
const stamp = (ms) => new Date(ms).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const snap30 = (ms) => { const d = new Date(ms); d.setMinutes(d.getMinutes() < 30 ? 0 : 30, 0, 0); return +d; };
const HOUR = 3600000;

const prefs = {
  get(k, d) { try { return localStorage.getItem('ltv.' + k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('ltv.' + k, v); } catch { /* private mode */ } },
};

// Parental controls: this device's unlock (from entering the PIN), sent with every request until it expires.
const unlockToken = () => { try { const t = JSON.parse(prefs.get('unlock', 'null')); return t && t.expiresAt > Date.now() ? t.token : ''; } catch { return ''; } };
// Sent under its pre-rename name: servers older than 2.4.0 only allow X-Luxxe-Unlock through CORS.
// Servers from 2.4.0 also accept X-Pulse-Unlock; switch once every server has updated.
const unlockHeaders = () => { const t = unlockToken(); return t ? { 'X-Luxxe-Unlock': t } : {}; };
// Video elements cannot send headers: the unlock goes in the URL.
const withUnlock = (p) => { const t = unlockToken(); return t && p && p.startsWith('/') && /^\/(vodplay|live|dl)\b/.test(p) ? p + (p.includes('?') ? '&' : '?') + 'pu=' + encodeURIComponent(t) : p; };

// Every call goes through Remote: same origin on the PC, or the paired server's tunnel in the web app.
async function api(url, opts = {}, retried = false) {
  let r;
  try {
    r = await fetch(Remote.url(url), { ...opts, headers: { 'Content-Type': 'application/json', ...Remote.headers(), ...unlockHeaders(), ...(opts.headers || {}) },
      body: opts.body && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body });
  } catch (e) { throw new Error(Remote.cloud ? 'Cannot reach your PrimeTV server' : e.message); }
  if (r.status === 401) {
    if (Remote.cloud) { if (!retried && await Remote.reauth()) return api(url, opts, true); throw new Error('Please sign in'); }
    fetch('/api/auth').then((x) => x.json()).then(showLogin, () => showLogin()); throw new Error('Please sign in');
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || r.statusText), { status: r.status });
  return j;
}
const media = (p) => Remote.media(withUnlock(p));   // video sources and download links (token in the URL in the web app)

let toastTimer;
function toast(msg, bad) {
  const t = $('#toast');
  t.textContent = msg; t.style.background = bad ? 'var(--rec)' : ''; t.style.color = bad ? '#fff' : '';
  t.hidden = false; clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 4000);
}

/* ---------- login ---------- */
function showLogin(a) {
  if (Remote.cloud) return;
  $('#login').hidden = false;
  if (a && a.usernameSet) { $('#loginUser').hidden = false; $('#loginUser').focus(); } else $('#loginPw').focus();
}
$('#loginForm').onsubmit = async (e) => {
  e.preventDefault();
  try { await api('/api/login', { method: 'POST', body: { username: $('#loginUser').value, password: $('#loginPw').value } }); location.reload(); }
  catch (err) { $('#loginErr').textContent = err.message; }
};

/* ---------- Metro press response: the tile tilts toward the pointer ---------- */
document.addEventListener('pointerdown', (e) => {
  const t = e.target.closest('.prog,.chan,.cat,#menu button,.item button,.nav button');
  if (!t || e.button > 0 || e.target.closest('.fav')) return;
  const b = t.getBoundingClientRect();
  t.style.setProperty('--rx', (-((e.clientY - b.top) / b.height - 0.5) * 8).toFixed(1) + 'deg');
  t.style.setProperty('--ry', (((e.clientX - b.left) / b.width - 0.5) * 8).toFixed(1) + 'deg');
  t.classList.add('tile-press');
  const off = () => { t.classList.remove('tile-press'); removeEventListener('pointerup', off); removeEventListener('pointercancel', off); };
  addEventListener('pointerup', off); addEventListener('pointercancel', off);
});

/* ---------- views ---------- */
let view = 'guide';
let dirtyGuide = false;
function setView(v) {
  view = v;
  document.querySelectorAll('#pivot button').forEach((b) => b.classList.toggle('on', b.dataset.view === v));
  document.querySelectorAll('.view').forEach((s) => { s.hidden = s.id !== 'view-' + v; });
  $('#pivot button.on')?.scrollIntoView({ block: 'nearest', inline: 'center' });   // the phone header scrolls sideways
  if (v === 'guide' && dirtyGuide) { dirtyGuide = false; loadGuide(true); }
  if (v === 'movies') openMovies();
  if (v === 'shows') openShows();
  if (v === 'downloads') loadDownloads();
  if (v === 'recordings') loadRecordings();
  if (v === 'schedule') loadSchedules();
  if (v === 'settings') loadSettings();
}
$('#pivot').onclick = (e) => e.target.dataset.view && setView(e.target.dataset.view);

/* ============================================================
   FAVORITES + CATEGORY RAIL
   ============================================================ */
const FAV = '__fav__';
let favs = new Set();
let cats = [];
const cur = { cat: FAV, q: '' };

async function loadFavs() { try { favs = new Set(await api('/api/favorites')); } catch { favs = new Set(); } }
async function setFav(id, on) {
  on ? favs.add(id) : favs.delete(id);
  updateFavCount();
  try { await api('/api/favorites/' + encodeURIComponent(id), { method: 'PUT', body: { on } }); }
  catch (e) { on ? favs.delete(id) : favs.add(id); updateFavCount(); toast(e.message, true); throw e; }
}
function updateFavCount() { const n = $('.cat.fav .n'); if (n) n.textContent = favs.size; }

async function loadRail() {
  try { cats = (await api('/api/categories')).sort((a, b) => a.name.localeCompare(b.name)); }
  catch { cats = []; }
  renderRail();
}
function renderRail() {
  const f = $('#catFind').value.toLowerCase().trim();
  const list = [el('button', { type: 'button', className: 'cat fav', onclick: () => selectCat(FAV) },
    el('span', { textContent: 'favorites' }), el('span', { className: 'n', textContent: favs.size }))];
  list[0].dataset.cat = FAV;
  cats.filter((c) => !f || c.name.toLowerCase().includes(f)).forEach((c) => {
    const b = el('button', { type: 'button', className: 'cat', title: c.name, onclick: () => selectCat(c.name) },
      el('span', { textContent: c.name }), el('span', { className: 'n', textContent: c.count }));
    b.dataset.cat = c.name; list.push(b);
  });
  $('#cats').replaceChildren(...list);
  markRail();
}
function markRail() {
  document.querySelectorAll('.cat').forEach((b) => b.classList.toggle('on', !cur.q && b.dataset.cat === cur.cat));
  $('.cat.on')?.scrollIntoView({ block: 'nearest' });   // keep the active category visible in the rail
}
function setTitle() {
  const name = cur.q ? 'search' : cur.cat === FAV ? 'favorites' : cur.cat;
  $('#catCur').textContent = cur.cat === FAV ? 'favorites' : cur.cat;
  $('#paneTitle').textContent = name;
  $('#paneTitle').title = cur.q ? `Results for "${cur.q}"` : '';
}
function selectCat(name) {
  cur.cat = name; cur.q = ''; $('#gq').value = '';
  prefs.set('cat', name);
  setCatsOpen(false);
  setTitle(); markRail(); loadGuide(true);
}
$('#catFind').oninput = renderRail;
// Phones (portrait): the category list opens over the guide from the "categories" button.
function catsOpen() { return $('#view-guide').classList.contains('cats-open'); }
function setCatsOpen(open) {
  if (open === catsOpen()) return;
  $('#view-guide').classList.toggle('cats-open', open);
  $('#catToggle').setAttribute('aria-expanded', String(open));
  if (open) { markRail(); $('#cats').scrollTop = 0; $('.cat.on')?.scrollIntoView({ block: 'nearest' }); }
  else if ($('#catFind').value) { $('#catFind').value = ''; renderRail(); }
}
$('#catToggle').onclick = () => setCatsOpen(!catsOpen());

let qt;
$('#gq').oninput = () => {
  clearTimeout(qt);
  qt = setTimeout(() => { cur.q = $('#gq').value.trim(); setTitle(); markRail(); loadGuide(true); }, 280);
};

/* ============================================================
   GUIDE
   ============================================================ */
let gFrom = 0, gOffset = 0, gTotal = 0, gBusy = false, gToken = 0, gSched = [];
let rowsList = [], progEls = [], gHours = 3;

const DAY = 24 * HOUR;
const ARCHIVE_BACK = 14 * DAY;   // furthest back the guide goes (providers keep catch-up for up to 14 days)
function initDays() {
  const days = $('#gDay'); days.replaceChildren();
  // past days: only catch-up channels have programmes there
  for (let i = -3; i < 0; i++) {
    const d = new Date(); d.setDate(d.getDate() + i); d.setHours(18, 0, 0, 0);
    days.append(el('option', { value: +d, textContent: (i === -1 ? 'yesterday' : d.toLocaleDateString([], { weekday: 'long' }).toLowerCase()) + ' (catch-up)' }));
  }
  for (let i = 0; i < 4; i++) {
    const d = new Date(); d.setDate(d.getDate() + i); d.setHours(i === 0 ? 0 : 18, 0, 0, 0);
    days.append(el('option', { value: i === 0 ? 'now' : +d, textContent: i === 0 ? 'today' : i === 1 ? 'tomorrow' : d.toLocaleDateString([], { weekday: 'long' }).toLowerCase() }));
  }
  days.value = 'now';   // the past days come first in the list
}
const nowStart = () => snap30(Date.now());
const clampFrom = (ms) => Math.min(Math.max(ms, snap30(Date.now() - ARCHIVE_BACK)), Date.now() + 70 * HOUR);
function jump(ms) { gFrom = clampFrom(ms); loadGuide(true); }
$('#gNow').onclick = () => { $('#gDay').value = 'now'; jump(nowStart()); };
$('#gPrev').onclick = () => jump(gFrom - 2 * HOUR);
$('#gNext').onclick = () => jump(gFrom + 2 * HOUR);
$('#gDay').onchange = () => jump($('#gDay').value === 'now' ? nowStart() : +$('#gDay').value);
$('#gOnly').onchange = () => loadGuide(true);

// The time ruler lives inside the scroll area (sticky), so its width always equals the program tracks'.
let gM = null;
const rulerShell = () => el('div', { className: 'ruler', 'aria-hidden': 'true' }, el('div', { className: 'sp' }), el('div', { className: 'tk' }));
function measure() {
  const track = Math.max(180, $('#rows .ruler .tk').clientWidth);
  const hours = track >= 640 ? 3 : 2;      // 3 hours on desktop / Tesla, 2 on tablets and phones
  return { track, hours, ppm: track / (hours * 60) };
}
function fillRuler(M) {
  const tk = $('#rows .ruler .tk'); tk.replaceChildren();
  const n = Date.now();
  const nowX = n >= gFrom && n < gFrom + M.hours * HOUR ? (n - gFrom) / 60000 * M.ppm : -1;
  const step = M.ppm * 30 >= 56 ? 30 : 60;
  for (let m = 0; m < M.hours * 60; m += step) {
    const x = m * M.ppm;
    if (nowX >= 0 && Math.abs(x - nowX) < 46 && x > 0) continue;   // keep the "now" tag clear of time labels
    const t = gFrom + m * 60000;
    const showDay = m === 0 && new Date(t).toDateString() !== new Date().toDateString();
    tk.append(el('span', { className: 't', style: `left:${x}px`, textContent: (showDay ? new Date(t).toLocaleDateString([], { weekday: 'short' }).toLowerCase() + ' ' : '') + clock(t) }));
  }
  if (nowX >= 0) tk.append(el('span', { className: 'now', style: `left:${nowX}px`, textContent: 'now' }));
}

function emptyState(kind, extra) {
  const m = {
    fav: ['no favorites yet', 'Tap the ☆ beside any channel to pin it here. Favorites are shared by everyone using this DVR.'],
    search: ['nothing found', `No channels match "${cur.q}".`],
    none: ['no guide data here', 'This category has no program data. Untick "only channels with guide data" to list its channels anyway.'],
    loading: ['loading guide', 'Downloading program data from your provider. The first time can take a minute.'],
    error: ['guide unavailable', extra || ''],
    setup: ['add your playlist', 'Open settings, enter your Xtream or M3U details, then reload the channel list.'],
  }[kind];
  return el('div', { className: 'empty' }, el('div', { className: 'big', textContent: m[0] }), el('p', { textContent: m[1] }));
}

let observer;
function watchSentinel() {
  if (observer) observer.disconnect();
  const s = $('#rows .sentinel'); if (!s) return;
  observer = new IntersectionObserver((en) => { if (en[0].isIntersecting && gOffset < gTotal) loadGuide(false); }, { root: $('#rows'), rootMargin: '240px' });
  observer.observe(s);
}

async function loadGuide(reset = true) {
  if (!reset && gBusy) return;
  if (reset) { gToken++; gOffset = 0; rowsList = []; progEls = []; }
  const tok = gToken; gBusy = true;
  if (!gFrom) gFrom = nowStart();
  if (reset) { $('#rows').replaceChildren(rulerShell()); gM = measure(); }
  const M = gM; gHours = M.hours;
  try {
    const q = cur.q;
    const r = await api(`/api/guide?from=${gFrom}&hours=${M.hours}&offset=${gOffset}&limit=40&only=${$('#gOnly').checked ? 1 : 0}&q=${encodeURIComponent(q)}&cat=${encodeURIComponent(q ? '' : cur.cat)}`);
    if (tok !== gToken) return;
    if (reset) gSched = await api('/api/schedules').catch(() => gSched);
    if (tok !== gToken) return;
    if (r.loading || r.error) {
      const rowsEl = $('#rows');
      if (r.loading) { rowsEl.replaceChildren(emptyState('loading')); setTimeout(() => view === 'guide' && tok === gToken && loadGuide(true), 4000); }
      else rowsEl.replaceChildren(emptyState('error', r.error + ' You can set a guide URL in settings.'));
      return;
    }
    gTotal = r.total;
    if (reset) {
      if (!r.total) { $('#rows').replaceChildren(emptyState(q ? 'search' : cur.cat === FAV ? 'fav' : 'none')); return; }
      fillRuler(M);
    }
    const rowsEl = $('#rows');
    rowsEl.querySelector('.sentinel')?.remove();
    r.rows.forEach((row, i) => {
      rowsList.push({ id: row.id, name: row.name, logo: row.logo, archive: row.archive || 0 });
      rowsEl.append(buildRow(row, r, M, i));
    });
    gOffset += r.rows.length;
    rowsEl.append(el('div', { className: 'sentinel' }));
    watchSentinel();
    tickProgress();
  } catch (e) {
    if (tok !== gToken) return;
    const needSetup = /not configured|No playlist|Login rejected/i.test(e.message);
    $('#rows').replaceChildren(needSetup ? emptyState('setup') : emptyState('error', e.message));
  } finally {
    if (tok === gToken) gBusy = false;
  }
}

function buildRow(row, r, M, i) {
  const fav = el('button', { type: 'button', className: 'fav' + (favs.has(row.id) ? ' on' : ''), textContent: favs.has(row.id) ? '★' : '☆',
    title: 'Favorite', 'aria-label': 'Favorite ' + row.name, 'aria-pressed': favs.has(row.id) });
  fav.onclick = async (ev) => {
    ev.stopPropagation();
    const on = !favs.has(row.id);
    try { await setFav(row.id, on); } catch { return; }
    fav.classList.toggle('on', on); fav.textContent = on ? '★' : '☆'; fav.setAttribute('aria-pressed', on);
    if (!on && cur.cat === FAV && !cur.q) { rowEl.remove(); toast(row.name + ' removed from favorites'); }
  };
  const chan = el('div', { className: 'chan', role: 'button', tabIndex: 0, title: 'Watch ' + row.name },
    fav, row.logo ? el('img', { src: row.logo, loading: 'lazy', alt: '', onerror() { this.remove(); } }) : null, el('span', { className: 'nm', textContent: row.name }));
  chan.onclick = () => playChannel(row);
  // preventDefault: the player takes focus, and Enter's default action would then press its close button.
  chan.onkeydown = (e) => { if (e.key === 'Enter' && e.target === chan) { e.preventDefault(); playChannel(row); } };

  const track = el('div', { className: 'track' });
  row.progs.forEach((p) => track.append(progTile(row, p, r, M)));
  if (!row.progs.length) track.append(el('div', { className: 'nodata', textContent: 'no guide data' }));
  const rowEl = el('div', { className: 'grow' }, chan, track);
  rowEl.style.setProperty('--i', i);
  return rowEl;
}

const isSched = (cid, p) => gSched.some((x) => x.channelId === cid && x.start === p.s);

// A programme the provider still has in its catch-up archive (ended, or on now: start over).
const inArchive = (row, p, now = Date.now()) => !!row.archive && p.s < now && p.s >= now - row.archive * DAY;

function progTile(row, p, r, M) {
  const s = Math.max(p.s, r.from), e = Math.min(p.e, r.to);
  const w = (e - s) / 60000 * M.ppm - 2;
  const now = Date.now();
  const airing = p.s <= now && p.e > now;
  const past = p.e <= now, arch = past && inArchive(row, p, now);
  const b = el('button', { type: 'button', className: 'prog' + (airing ? ' now' : '') + (past ? ' past' : '') + (arch ? ' arch' : '') + (isSched(row.id, p) ? ' sched' : ''),
    title: p.t + (arch ? ' (catch-up)' : '') },
    el('span', { className: 'ti', textContent: p.t }), w >= 110 ? el('span', { className: 'tm', textContent: clock(p.s) }) : null);
  b.style.left = (s - r.from) / 60000 * M.ppm + 'px';
  b.style.width = Math.max(4, w) + 'px';
  if (airing) { const bar = el('i', { className: 'bar' }); b.append(bar); progEls.push({ bar, s: p.s, e: p.e }); }
  b.onclick = (ev) => openMenu(ev, row, p, b);
  b.oncontextmenu = (ev) => { ev.preventDefault(); openMenu(ev, row, p, b); };   // right-click, and long-press on touch
  return b;
}

function tickProgress() {
  const n = Date.now();
  progEls.forEach(({ bar, s, e }) => bar.style.setProperty('--p', Math.max(0, Math.min(100, (n - s) / (e - s) * 100)) + '%'));
}
setInterval(tickProgress, 30000);
setInterval(() => { if (view === 'guide' && $('#stage').hidden && $('#menu').hidden && $('#rows').scrollTop < 40) loadGuide(true); }, 10 * 60000);
let rt; addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => view === 'guide' && loadGuide(true), 300); });

/* ---------- share a channel as an M3U link ---------- */
async function copyText(text) {
  try { if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; } } catch { /* fall through */ }
  const ta = el('textarea', { value: text, readOnly: true });
  Object.assign(ta.style, { position: 'fixed', top: '0', left: '0', opacity: '0' });
  document.body.append(ta); ta.focus(); ta.select(); ta.setSelectionRange(0, text.length);
  let done = false;
  try { done = document.execCommand('copy'); } catch { done = false; }
  ta.remove();
  return done;
}
async function shareChannel(ch) {
  try {
    const r = await api('/api/share/' + encodeURIComponent(ch.id));
    if (await copyText(r.url)) toast(`Provider link for ${ch.name} copied. It includes your provider login`);
    else window.prompt('Copy this provider link for ' + ch.name, r.url);   // no clipboard access (plain http on some browsers)
  } catch (e) { toast(e.message, true); }
}

/* ---------- action sheet: click, right-click or long-press a program ---------- */
function closeMenu() { $('#menu').hidden = true; }
function openMenu(ev, row, p, tile) {
  closeMenu();
  const now = Date.now(), airing = p.s <= now && p.e > now;
  const existing = gSched.find((x) => x.channelId === row.id && x.start === p.s);
  const act = (label, cls, fn, dot) => el('button', { type: 'button', className: cls || '', onclick: () => { closeMenu(); fn(); } }, dot ? el('i', { className: 'dot' }) : null, label);
  const items = [el('div', { className: 'hd' },
    el('b', { textContent: p.t }),
    el('div', { className: 'muted', textContent: `${row.name} · ${dayLabel(p.s)} ${clock(p.s)} to ${clock(p.e)}${airing ? ' · on now' : ''}` }),
    p.d ? el('p', { textContent: p.d }) : null)];
  const ended = p.e <= now, arch = inArchive(row, p, now);
  if (airing) items.push(act('watch now', 'go', () => playChannel(row)));
  if (airing && arch) items.push(act('⟲ start over (from the beginning)', '', () => playCatchup(row, p)));
  if (ended && arch) {
    items.push(act('▶ watch (catch-up)', 'go', () => playCatchup(row, p)));
    items.push(act('record from the catch-up archive', '', () => recordCatchup(row, p), true));
  }
  if (ended && !arch) items.push(el('div', { className: 'muted note', textContent: row.archive ? `Older than the ${row.archive}-day catch-up archive of ${row.name}.` : `${row.name} has no catch-up archive, so ended programmes can't be replayed.` }));
  if (row.archive) items.push(act(`⟲ catch-up list for ${row.name}`, '', () => openCatchup(row)));
  items.push(act('copy m3u link for ' + row.name, '', () => shareChannel(row)));
  if (existing) items.push(act('cancel this recording', '', () => unschedule(existing, tile)));
  else if (!ended) {
    items.push(act(airing ? 'record from now' : 'record', '', () => schedule(row, p, 'none', tile), true));
    items.push(act('record every day at this time', '', () => schedule(row, p, 'daily', tile), true));
    items.push(act('record every week at this time', '', () => schedule(row, p, 'weekly', tile), true));
  }
  const m = $('#menu');
  m.replaceChildren(...items);
  m.hidden = false;
  const coarse = matchMedia('(pointer:coarse), (hover:none)').matches || innerWidth < 600;
  if (coarse) { Object.assign(m.style, { left: '0', right: '0', top: 'auto', bottom: '0', width: '100%' }); }
  else {
    const rect = tile.getBoundingClientRect();
    const cx = ev.clientX || rect.left + 12, cy = ev.clientY || rect.bottom;
    m.style.width = ''; m.style.right = 'auto'; m.style.bottom = 'auto';
    m.style.left = Math.max(8, Math.min(cx, innerWidth - m.offsetWidth - 8)) + 'px';
    m.style.top = Math.max(8, Math.min(cy, innerHeight - m.offsetHeight - 8)) + 'px';
  }
  m.querySelector('button')?.focus({ preventScroll: true });
}
addEventListener('pointerdown', (e) => { if (!$('#menu').hidden && !e.target.closest('#menu')) closeMenu(); }, true);
$('#rows').addEventListener('scroll', closeMenu, { passive: true });

async function schedule(row, p, repeat, tile) {
  try {
    const s = await api('/api/schedules', { method: 'POST', body: { channelId: row.id, start: new Date(p.s).toISOString(), end: new Date(p.e).toISOString(), title: p.t, repeat } });
    gSched.push(s); tile && tile.classList.add('sched');
    const airing = p.s <= Date.now() && p.e > Date.now();
    toast(airing ? `Recording ${p.t} starts within 15 seconds` : `Scheduled: ${p.t}, ${dayLabel(p.s)} ${clock(p.s)}${repeat === 'none' ? '' : ' (' + repeat + ')'}`);
    if (airing) setTimeout(pollStatus, 17000);
  } catch (e) { toast(e.message, true); }
}
async function unschedule(s, tile) {
  try { await api('/api/schedules/' + s.id, { method: 'DELETE' }); gSched = gSched.filter((x) => x.id !== s.id); tile && tile.classList.remove('sched'); toast('Recording cancelled'); }
  catch (e) { toast(e.message, true); }
}

/* ============================================================
   PLAYER
   ============================================================ */
let hls = null, stageChan = null;
const video = $('#video');
// Live streams start on the PC: ffmpeg connects to the provider and converts the first segment before
// the playlist exists (the server waits up to 30 s), and the request then crosses the tunnel. hls.js's
// defaults give up on the first playlist after 20 s, and a stream that ffmpeg restarts mid-show answers
// the next playlist reload just as slowly, so allow for both.
const HLS_CONFIG = {
  liveSyncDurationCount: 3, maxBufferLength: 30,
  manifestLoadPolicy: { default: { maxTimeToFirstByteMs: Infinity, maxLoadTimeMs: 45000,
    timeoutRetry: { maxNumRetry: 2, retryDelayMs: 0, maxRetryDelayMs: 0 },
    errorRetry: { maxNumRetry: 2, retryDelayMs: 2000, maxRetryDelayMs: 8000 } } },
  playlistLoadPolicy: { default: { maxTimeToFirstByteMs: 40000, maxLoadTimeMs: 45000,
    timeoutRetry: { maxNumRetry: 2, retryDelayMs: 0, maxRetryDelayMs: 0 },
    errorRetry: { maxNumRetry: 3, retryDelayMs: 1000, maxRetryDelayMs: 8000 } } },
};
const RESTART_LIMIT = 6;          // full player restarts in a row before we stop and ask
const STALL_MS = 25000;           // no picture progress this long while playing = stuck
const FIRST_PICTURE_MS = 75000;   // before the first picture: server start (30 s) + tunnel + first segments
let play = null;                  // the current source: { src, restarts, timers }
function clearPlayTimers() { if (play) { clearTimeout(play.retry); clearInterval(play.watch); } }
function stopVideo() {
  if (window.saveProgress) saveProgress();   // movies/episodes: remember where playback stopped
  clearPlayTimers(); play = null;
  video.onerror = video.ontimeupdate = video.onpause = video.onended = video.onloadedmetadata = video.onplaying = null;
  if (hls) { hls.destroy(); hls = null; }
  video.removeAttribute('src'); video.load();
  $('#stStatus').replaceChildren();
}
const status = (m, retry) => {
  $('#stStatus').replaceChildren(m || '', retry ? el('button', { type: 'button', className: 'solid', textContent: 'try again', onclick: () => play && restartPlayer(true) }) : '');
};
// The server explains a failed start in its JSON body ({ error, detail }); show that, not "networkError".
function hlsErrorText(d) {
  const x = d.networkDetails;
  let body = '';
  try { body = x && typeof x.responseText === 'string' ? x.responseText : ''; } catch { /* responseType not text */ }
  try { const j = JSON.parse(body); if (j && j.error) return j.error + (j.detail ? ': ' + j.detail : ''); } catch { /* not JSON */ }
  const code = d.response && d.response.code;
  if (code === 401 || code === 403) return 'The server refused the stream (signed out?). Reload the page.';
  if (code) return `The server replied HTTP ${code} (${d.details})`;
  if (/TimeOut/i.test(d.details)) return 'The server took too long to start the stream';
  return 'Could not reach the server (' + d.details + ')';
}
// A fatal hls.js error leaves the player dead: hls.startLoad() does not re-request a playlist that never
// loaded, so the old "retrying" spun forever. Rebuild the player instead, backing off, then stop and ask.
function restartPlayer(manual) {
  if (!play) return;
  const p = play;
  clearTimeout(p.retry);
  if (manual) p.restarts = 0;
  if (hls) { hls.destroy(); hls = null; }
  startHls(p);
}
function failPlayer(why) {
  const p = play;
  if (!p) return;
  if (hls) { hls.destroy(); hls = null; }
  p.restarts++;
  if (p.restarts > RESTART_LIMIT) { status(`Playback stopped. ${why}.`, true); return; }
  const wait = Math.min(15000, 1000 * 2 ** p.restarts);
  status(`${why}. Retrying in ${Math.round(wait / 1000)} s (attempt ${p.restarts} of ${RESTART_LIMIT})…`);
  clearTimeout(p.retry);
  p.retry = setTimeout(() => { if (play === p) restartPlayer(false); }, wait);
}
function startHls(p) {
  const h = hls = new Hls({ ...HLS_CONFIG, ...(p.hlsExtra || {}) });
  h.loadSource(p.src); h.attachMedia(video);
  h.on(Hls.Events.MANIFEST_PARSED, () => video.play().catch(() => {}));
  h.on(Hls.Events.FRAG_BUFFERED, () => { if (hls === h) p.progressAt = Date.now(); });
  h.on(Hls.Events.ERROR, (_, d) => {
    if (hls !== h) return;
    console.warn('hls', d.type, d.details, d.fatal ? '(fatal)' : '', d.response || '');
    if (!d.fatal) return;
    if (d.type === Hls.ErrorTypes.MEDIA_ERROR && !p.mediaRecovered) { p.mediaRecovered = true; h.recoverMediaError(); return; }
    failPlayer(d.type === Hls.ErrorTypes.NETWORK_ERROR ? hlsErrorText(d) : 'Playback failed (' + d.details + ')');
  });
}
function attach(src, opts = {}) {
  stopVideo();
  src = media(src);
  status(opts.status || 'Starting stream… the first picture takes about 10 seconds.');
  if (src.includes('.m3u8') && window.Hls && Hls.isSupported()) {
    const p = play = { src, restarts: 0, progressAt: Date.now(), lastTime: -1, hlsExtra: opts.hls };
    video.onplaying = () => { if (play === p) { p.restarts = 0; p.mediaRecovered = false; status(''); } };
    // Watchdog: hls.js can sit without a fatal error (a restarted ffmpeg numbers its segments from 0
    // again, the tunnel drops a request silently). If the picture has not moved for STALL_MS while the
    // viewer has not paused, rebuild the player.
    p.watch = setInterval(() => {
      if (play !== p || !hls) return;
      const t = video.currentTime;
      if (t !== p.lastTime) { p.lastTime = t; if (!video.paused) p.progressAt = Date.now(); return; }
      if (video.paused && video.readyState >= 2) { p.progressAt = Date.now(); return; }   // paused by the viewer
      if (Date.now() - p.progressAt > (t > 0 ? STALL_MS : FIRST_PICTURE_MS)) {
        p.progressAt = Date.now();
        failPlayer('The stream stalled');
      }
    }, 5000);
    startHls(p);
  } else {
    video.onplaying = () => status('');
    video.src = src; video.play().catch(() => {});
  }
}
function openStage(title, actions, src, opts) {
  $('#stTitle').textContent = title;
  $('#stActions').replaceChildren(...actions);
  $('#stNext').replaceChildren();
  $('#stage').hidden = false;
  attach(src, opts);
  $('#stClose').focus({ preventScroll: true });
}
function closeStage() { stopVideo(); $('#stage').hidden = true; stageChan = null; }
$('#stClose').onclick = closeStage;

function zap(dir) {
  if (!stageChan) return;
  const i = rowsList.findIndex((c) => c.id === stageChan.id);
  const n = rowsList[i + dir];
  if (n) playChannel(n);
}

async function nowTitle(id) {
  try {
    const e = await api('/api/epg/' + encodeURIComponent(id)), now = Date.now();
    return (e.find((x) => x.start <= now && x.end > now) || {}).title || '';
  } catch { return ''; }
}
function playChannel(ch) {
  stageChan = ch;
  const favBtn = el('button', { type: 'button', textContent: favs.has(ch.id) ? '★ favorite' : '☆ favorite' });
  favBtn.onclick = async () => {
    const on = !favs.has(ch.id);
    try { await setFav(ch.id, on); favBtn.textContent = on ? '★ favorite' : '☆ favorite'; dirtyGuide = true; } catch { /* toasted */ }
  };
  const sel = el('select', { 'aria-label': 'Recording length' },
    ...[['until I stop', 0], ['30 minutes', 30], ['1 hour', 60], ['2 hours', 120], ['3 hours', 180]].map(([l, v]) => el('option', { value: v, textContent: l })));
  const rec = el('button', { type: 'button', className: 'rec', textContent: '● record' });
  rec.onclick = async () => {
    try { await api('/api/record', { method: 'POST', body: { channelId: ch.id, minutes: +sel.value, title: await nowTitle(ch.id) } }); rec.textContent = '● recording'; toast('Recording ' + ch.name); pollStatus(); }
    catch (e) { toast(e.message, true); }
  };
  const share = el('button', { type: 'button', textContent: '⧉ copy m3u link', title: 'Copy the provider stream link (includes your provider login)', onclick: () => shareChannel(ch) });
  const rewind = ch.archive ? el('button', { type: 'button', textContent: '⟲ catch-up', title: `Programmes from the last ${ch.archive} day${ch.archive > 1 ? 's' : ''}`, onclick: () => openCatchup(ch) }) : null;
  openStage(ch.name, [favBtn, rewind, share, sel, rec,
    el('button', { type: 'button', textContent: '▲ previous', onclick: () => zap(-1) }),
    el('button', { type: 'button', textContent: '▼ next', onclick: () => zap(1) })],
  `/live/${encodeURIComponent(ch.id)}/index.m3u8`);
  api('/api/epg/' + encodeURIComponent(ch.id)).then((list) => {
    if (stageChan !== ch) return;
    const n = Date.now();
    const upcoming = list.filter((e) => e.end > n).slice(0, 4);
    $('#stNext').replaceChildren(...upcoming.map((e, i) => el('div', {},
      el('b', { textContent: e.title }), el('span', { className: 'muted', textContent: `${i === 0 && e.start <= n ? 'now · ' : ''}${clock(e.start)} to ${clock(e.end)}` }))));
  }).catch(() => {});
}

/* ============================================================
   CATCH-UP: the provider's archive of past programmes
   ============================================================ */
const catchupSrc = (ch, s, e) => `/catchup/${encodeURIComponent(ch.id)}/${s}/${e}/index.m3u8`;
const floorMin = (ms) => Math.floor(ms / 60000) * 60000;

// p: { t, d, s, e } as in the guide. Programmes on now replay from their start up to the present.
function playCatchup(ch, p) {
  stageChan = null;
  const s = floorMin(p.s), e = p.e;
  const ended = e <= Date.now();
  const rec = ended ? el('button', { type: 'button', className: 'rec', textContent: '● record this', onclick: () => recordCatchup(ch, p) }) : null;
  openStage(`${p.t} · ${ch.name}`, [
    el('button', { type: 'button', textContent: '● back to live', onclick: () => playChannel(ch) }),
    el('button', { type: 'button', textContent: '⟲ catch-up list', onclick: () => openCatchup(ch) }),
    el('button', { type: 'button', textContent: '⟲ start over', onclick: () => { video.currentTime = 0; video.play().catch(() => {}); } }),
    rec], catchupSrc(ch, s, e),
  { hls: { startPosition: 0 }, status: "Fetching from your provider's archive… the first picture takes up to 30 seconds." });
  $('#stNext').replaceChildren(el('div', {}, el('b', { textContent: p.t }),
    el('span', { className: 'muted', textContent: `${dayLabel(p.s)} ${clock(p.s)} to ${clock(p.e)} · catch-up${ended ? '' : ' (still on: plays up to now)'}` })),
    p.d ? el('div', {}, el('span', { className: 'muted', textContent: p.d })) : '');
}

async function recordCatchup(ch, p, opts = {}) {
  try {
    const r = await api('/api/record', { method: 'POST', body: { channelId: ch.id, title: p.t, archive: { start: p.s, end: p.e }, pad: opts.pad !== false } });
    toast(`Recording ${p.t} from the catch-up archive. It saves faster than real time and shows under recordings.`);
    pollStatus();
    return r;
  } catch (e) { toast(e.message, true); }
}

// The channel's catch-up list (newest first, by day), plus a free time range for anything the guide misses.
async function openCatchup(ch) {
  const current = showSheet(`catch-up · ${ch.name}`, { meta: [`the last ${ch.archive} day${ch.archive > 1 ? 's' : ''}`, 'watch or record anything still in your provider\'s archive'] });
  $('#shBody').replaceChildren(el('div', { className: 'muted', textContent: 'loading the archive…' }));
  let r;
  try { r = await api('/api/catchup/' + encodeURIComponent(ch.id)); }
  catch (e) { if (current()) $('#shBody').replaceChildren(el('div', { className: 'err', textContent: e.message })); return; }
  if (!current()) return;
  const body = [];
  if (r.listingError) body.push(el('div', { className: 'muted', textContent: `The provider's archive list did not load (${r.listingError}); showing the guide instead.` }));
  if (!r.items.length) body.push(el('div', { className: 'muted', textContent: 'No programme listings for this channel. Use a time range below.' }));
  let day = '';
  for (const it of r.items) {
    const d = dayLabel(it.start);
    if (d !== day) { day = d; body.push(el('div', { className: 'cu-day', textContent: d === dayLabel(Date.now()) ? 'today' : d })); }
    const p = { t: it.title || 'Untitled', d: it.desc, s: it.start, e: it.end };
    const missing = it.archived === false && !it.airing;
    body.push(el('div', { className: 'ep cu' + (missing ? ' gone' : '') },
      el('div', { className: 'et' }, el('span', { textContent: p.t }),
        el('small', { className: missing ? 'err' : '', textContent: `${clock(it.start)} to ${clock(it.end)}${it.airing ? ' · on now' : ''}${missing ? ' · the provider says this one is not archived' : ''}` })),
      el('button', { type: 'button', className: 'solid', textContent: it.airing ? '⟲ start over' : '▶ watch', onclick: () => { sheetClose(); playCatchup(ch, p); } }),
      it.airing ? null : el('button', { type: 'button', textContent: '● record', onclick: () => recordCatchup(ch, p) })));
  }
  body.push(customRange(ch, r.from));
  $('#shBody').replaceChildren(...body);
}

// Any stretch of the archive: e.g. a game that ran past its guide slot.
function customRange(ch, from) {
  const pad = (n) => String(n).padStart(2, '0');
  const local = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`; };
  const start = el('input', { type: 'datetime-local', min: local(from), max: local(Date.now()), value: local(floorMin(Date.now() - 3 * HOUR)), 'aria-label': 'Start time' });
  const mins = el('input', { type: 'number', min: 1, max: 720, step: 1, value: 180, 'aria-label': 'Length in minutes' });
  const pick = () => {
    const s = floorMin(new Date(start.value).getTime()), m = Math.round(+mins.value);
    if (!(s > 0) || !(m > 0)) { toast('Pick a start time and a length', true); return null; }
    return { t: `${ch.name} ${dayLabel(s)} ${clock(s)}`, d: '', s, e: Math.min(s + m * 60000, Date.now()) };
  };
  return el('div', { className: 'cu-range' },
    el('div', { className: 'cu-day', textContent: 'any time range' }),
    el('div', { className: 'row' }, el('label', {}, 'from ', start), el('label', {}, 'minutes ', mins)),
    el('div', { className: 'row' },
      el('button', { type: 'button', textContent: '▶ watch', onclick: () => { const p = pick(); if (p) { sheetClose(); playCatchup(ch, p); } } }),
      el('button', { type: 'button', textContent: '● record', onclick: () => { const p = pick(); if (p) recordCatchup(ch, p, { pad: false }); } })));
}

/* ---------- keyboard (desktop speed) ---------- */
addEventListener('keydown', (e) => {
  const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement.tagName);
  if (e.key === 'Escape') { if (!$('#sheet').hidden) sheetClose(); else if (!$('#menu').hidden) closeMenu(); else if (!$('#stage').hidden) closeStage(); else if (catsOpen()) { setCatsOpen(false); $('#catToggle').focus(); } return; }
  if (!$('#stage').hidden && !typing) {
    if (e.key === 'ArrowUp' || e.key === 'PageUp') { e.preventDefault(); zap(-1); }
    if (e.key === 'ArrowDown' || e.key === 'PageDown') { e.preventDefault(); zap(1); }
    return;
  }
  if (e.key === '/' && !typing) { e.preventDefault(); setView('guide'); $('#gq').focus(); }
});

/* ============================================================
   RECORDINGS
   ============================================================ */
async function pollStatus() {
  try {
    const s = await api('/api/record/status');
    const bt = `recording ${s.active.length}`;
    if ($('#recbadge').hidden !== !s.active.length) $('#recbadge').hidden = !s.active.length;
    if ($('#recText').textContent !== bt) $('#recText').textContent = bt;
    if (view === 'recordings') renderActive(s);
  } catch { /* ignore */ }
}
let activeSig = '';
function activeInfo(r) {
  if (r.archive) {
    const total = (r.archive.end - r.archive.start) / 1000;
    return `${fmtSize(r.bytes)} · from catch-up (aired ${stamp(r.archive.start)}) · ${Math.min(100, Math.round(r.archive.done / total * 100))}% saved${r.status === 'processing' ? ' · removing commercials…' : ''}`;
  }
  return `${fmtSize(r.bytes)} · started ${stamp(r.startedAt)}${r.endAt ? ' · ends ' + clock(r.endAt) : ''}${r.status === 'processing' ? ' · removing commercials…' : ''}`;
}
function renderActive(s) {
  // rebuild only when recordings start/stop; otherwise patch text so the stop button doesn't flicker
  const sig = s.active.map((r) => r.id + r.status).join() + '|' + s.recent.filter((r) => r.error).slice(0, 3).map((r) => r.id).join();
  if (sig === activeSig) {
    s.active.forEach((r) => { const n = document.querySelector('.rec-' + r.id); if (n && n.textContent !== activeInfo(r)) n.textContent = activeInfo(r); });
    return;
  }
  activeSig = sig;
  $('#active').replaceChildren(
    ...s.active.map((r) => el('div', { className: 'item live' },
      el('div', { className: 't' }, el('b', { textContent: r.title || r.name }),
        r.title ? el('div', { className: 'muted', textContent: r.name }) : null,
        el('div', { className: 'muted rec-' + r.id, textContent: activeInfo(r) })),
      el('button', { type: 'button', textContent: 'stop', onclick: async () => { await api(`/api/record/${r.id}/stop`, { method: 'POST' }); setTimeout(() => { pollStatus(); loadRecordings(); }, 1500); } }))),
    ...s.recent.filter((r) => r.error).slice(0, 3).map((r) => el('div', { className: 'item' }, el('div', { className: 't' }, el('span', { className: 'err', textContent: `${r.title || r.name}: ${r.error}` })))));
}
async function loadRecordings() {
  const list = await api('/api/recordings').catch(() => []);
  renderActive(await api('/api/record/status').catch(() => ({ active: [], recent: [] })));
  $('#recList').replaceChildren(...(list.length ? list.map((r) => el('div', { className: 'item' },
    el('div', { className: 't' }, el('b', { textContent: r.name }), el('div', { className: 'muted', textContent: `${fmtSize(r.size)} · ${stamp(r.mtime)}${r.recording ? ' · recording' : ''}` })),
    r.playable
      ? el('button', { type: 'button', className: 'solid', textContent: '▶ play', onclick: () => {
        stageChan = null;
        openStage(r.name.replace(/\.mp4$/i, ''), [el('a', { className: 'btn', href: media(`/rec/${encodeURIComponent(r.name)}?download=1`), textContent: 'download' })], `/rec/${encodeURIComponent(r.name)}`);
      } })
      : el('a', { className: 'btn', href: media(`/rec/${encodeURIComponent(r.name)}?download=1`), textContent: 'download (mkv)' }),
    el('button', { type: 'button', textContent: 'delete', disabled: r.recording, onclick: async () => { if (confirm('Delete ' + r.name + '?')) { await api('/api/recordings/' + encodeURIComponent(r.name), { method: 'DELETE' }); loadRecordings(); } } })))
    : [el('div', { className: 'empty' }, el('div', { className: 'big', textContent: 'no recordings yet' }), el('p', { textContent: 'Right-click any program in the guide to record it.' }))]));
}

/* ============================================================
   SCHEDULE (manual form + list)
   ============================================================ */
let pickedCh = null;
let sqt;
$('#sq').oninput = () => { clearTimeout(sqt); sqt = setTimeout(async () => {
  const r = await api('/api/channels?limit=30&q=' + encodeURIComponent($('#sq').value)).catch(() => ({ items: [] }));
  $('#sch').replaceChildren(...r.items.map((c) => el('option', { value: c.id, textContent: c.name })));
  if (r.items[0]) { $('#sch').selectedIndex = 0; pickedCh = r.items[0]; }
}, 250); };
$('#sch').onchange = () => { pickedCh = { id: $('#sch').value }; };
$('#schedForm').onsubmit = async (e) => {
  e.preventDefault(); $('#schedErr').textContent = '';
  try {
    const id = $('#sch').value || (pickedCh && pickedCh.id);
    if (!id) throw new Error('Pick a channel');
    await api('/api/schedules', { method: 'POST', body: { channelId: id, start: new Date($('#sStart').value).toISOString(), end: new Date($('#sEnd').value).toISOString(), title: $('#sTitle').value, repeat: $('#sRepeat').value } });
    loadSchedules();
  } catch (err) { $('#schedErr').textContent = err.message; }
};
async function loadSchedules() {
  if (!$('#sStart').value) {
    const d = new Date(Date.now() + HOUR); d.setMinutes(0, 0, 0);
    const iso = (x) => new Date(x - x.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    $('#sStart').value = iso(d); $('#sEnd').value = iso(new Date(+d + HOUR));
  }
  const l = await api('/api/schedules').catch(() => []);
  $('#schedList').replaceChildren(...(l.length ? l.map((s) => el('div', { className: 'item' },
    el('div', { className: 't' }, el('b', { textContent: s.title || s.channelName }),
      el('div', { className: 'muted', textContent: `${stamp(s.start)} to ${clock(s.end)} · ${s.repeat === 'none' ? 'once' : s.repeat} · ${s.channelName}${s.lastError ? ' · ' + s.lastError : ''}` })),
    el('button', { type: 'button', textContent: 'remove', onclick: async () => { await api('/api/schedules/' + s.id, { method: 'DELETE' }); loadSchedules(); } })))
    : [el('div', { className: 'empty' }, el('div', { className: 'big', textContent: 'nothing scheduled' }))]));
}

/* ============================================================
   SETTINGS
   ============================================================ */
const ACCENTS = [['teal', 'oklch(0.52 0.11 215)'], ['blue', 'oklch(0.52 0.13 255)'], ['green', 'oklch(0.5 0.11 150)'], ['magenta', 'oklch(0.5 0.16 335)'], ['orange', 'oklch(0.5 0.12 52)']];
function applyPrefs() {
  document.documentElement.dataset.accent = prefs.get('accent', 'teal');
  document.documentElement.dataset.theme = prefs.get('theme', 'auto');
  document.querySelectorAll('#accents button').forEach((b) => b.setAttribute('aria-checked', b.dataset.accent === document.documentElement.dataset.accent));
  document.querySelectorAll('#themes button').forEach((b) => b.setAttribute('aria-checked', b.dataset.theme === document.documentElement.dataset.theme));
}
$('#accents').replaceChildren(...ACCENTS.map(([name, color]) => {
  const b = el('button', { type: 'button', title: name, role: 'radio', 'aria-label': name, onclick: () => { prefs.set('accent', name); applyPrefs(); } });
  b.dataset.accent = name; b.style.background = color; return b;
}));
$('#themes').onclick = (e) => { const t = e.target.dataset.theme; if (t) { prefs.set('theme', t); applyPrefs(); } };
$('#themes').querySelectorAll('button').forEach((b) => b.setAttribute('role', 'radio'));

let allCats = [];
async function saveHidden() {
  await api('/api/categories/hidden', { method: 'PUT', body: { hidden: allCats.filter((c) => c.hidden).map((c) => c.name) } });
  dirtyGuide = true; catSummary(); loadRail();
}
const catSummary = () => { $('#catSummary').textContent = allCats.length ? `${allCats.filter((c) => !c.hidden).length} of ${allCats.length} categories shown` : ''; };
function renderCatPanel() {
  const f = $('#catFilter').value.toLowerCase();
  $('#catList').replaceChildren(...allCats.filter((c) => c.name.toLowerCase().includes(f)).map((c) => {
    const cb = el('input', { type: 'checkbox', checked: !c.hidden, onchange: async () => { c.hidden = !cb.checked; await saveHidden(); } });
    return el('label', {}, cb, el('span', { textContent: c.name }), el('small', { textContent: c.count }));
  }));
}
$('#manageCats').onclick = async () => {
  const p = $('#catPanel');
  if (!p.hidden) { p.hidden = true; return; }
  try {
    allCats = (await api('/api/categories?all=1')).sort((a, b) => a.name.localeCompare(b.name));
    $('#catFilter').value = ''; renderCatPanel(); catSummary(); p.hidden = false;
  } catch (e) { $('#catSummary').textContent = 'Save your playlist and press "test & reload" first (' + e.message + ')'; }
};
$('#catFilter').oninput = renderCatPanel;
const bulk = (hide) => async () => {
  const f = $('#catFilter').value.toLowerCase();
  allCats.forEach((c) => { if (c.name.toLowerCase().includes(f)) c.hidden = hide; });
  await saveHidden(); renderCatPanel();
};
$('#catShowAll').onclick = bulk(false);
$('#catHideAll').onclick = bulk(true);

const typeUi = () => { $('#xtreamF').hidden = $('#sType').value !== 'xtream'; $('#m3uF').hidden = $('#sType').value !== 'm3u'; };
$('#sType').onchange = typeUi;
/* ---------- folder picker: the native dialog on the PC, otherwise browse the server's folders ---------- */
let pkResolve = null, pkCur = '';
let pkSeq = 0;
async function pkLoad(p) {
  $('#pkErr').textContent = '';
  const seq = ++pkSeq;
  $('#pkUse').disabled = $('#pkUp').disabled = true;   // no "use this folder" until the folder you opened has loaded
  try {
    const r = await api('/api/fs?path=' + encodeURIComponent(p || ''));
    if (seq !== pkSeq) return;   // a newer click won
    pkCur = r.path; $('#pkPath').value = r.path; $('#pkUp').disabled = !r.path; $('#pkUse').disabled = !r.path;
    $('#pkUp').onclick = () => pkLoad(r.parent || '');
    $('#pkList').replaceChildren(...(r.dirs.length ? r.dirs.map((d) => el('button', { type: 'button', textContent: (r.roots ? '' : '📁 ') + d.name, onclick: () => pkLoad(d.path) }))
      : [el('p', { className: 'muted', textContent: 'No sub-folders here.' })]));
  } catch (e) { if (seq === pkSeq) { $('#pkErr').textContent = e.message; $('#pkUse').disabled = !pkCur; $('#pkUp').disabled = false; } }
}
function pickServerFolder(start) {
  $('#picker').hidden = false;
  pkLoad(start || '');
  return new Promise((r) => { pkResolve = r; });
}
const pkDone = (v) => { $('#picker').hidden = true; const r = pkResolve; pkResolve = null; if (r) r(v); };
$('#pkClose').onclick = () => pkDone(null);
$('#pkUse').onclick = () => pkDone(pkCur || null);
$('#pkGo').onclick = () => pkLoad($('#pkPath').value.trim());
$('#pkPath').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); pkLoad($('#pkPath').value.trim()); } };
for (const [btn, input] of [['#browseDl', '#sDlDir'], ['#browse', '#sDir'], ['#browseTv', '#sTvDir'], ['#browseMovies', '#sMovieDir'],
  ['#browseKidsMovies', '#sKidsMovieDir'], ['#browseKidsTv', '#sKidsTvDir']]) {
  $(btn).hidden = false;
  $(btn).onclick = async () => {
    const d = window.desktop ? await window.desktop.pickFolder() : await pickServerFolder($(input).value.trim());
    if (d) $(input).value = d;
  };
}

async function loadSettings() {
  Remote.paintAccount();
  const adminUser = Remote.role === 'admin';
  $('#setForm').hidden = !adminUser;
  loadRemote(); loadUpdate(); loadParental();
  if (!adminUser) { $('#urls').hidden = true; const sys = await api('/api/system').catch(() => null); if (sys) paintAbout(sys); return; }
  const [c, sys, tv] = await Promise.all([api('/api/settings'), api('/api/system'), api('/api/shows').catch(() => null)]);
  const opts = (sel, map, val) => { if (map) $(sel).replaceChildren(...Object.entries(map).map(([value, textContent]) => el('option', { value, textContent }))); $(sel).value = val; };
  opts('#sTvMonitor', tv && tv.options.monitor, c.tvMonitor); opts('#sTvNewSeasons', tv && tv.options.newSeasons, c.tvNewSeasons);
  $('#sTvDir').value = c.tvDir || ''; $('#sTvDir').placeholder = (c.downloadDir || '') + (c.downloadDir && c.downloadDir.includes('/') ? '/' : '\\') + 'TV Shows';
  const inDl = (name) => (c.downloadDir || '') + (c.downloadDir && c.downloadDir.includes('/') ? '/' : '\\') + name;
  $('#sKidsMovieDir').value = c.kidsMovieDir || ''; $('#sKidsMovieDir').placeholder = inDl('Kids Movies');
  $('#sKidsTvDir').value = c.kidsTvDir || ''; $('#sKidsTvDir').placeholder = inDl('Kids TV Shows');
  $('#sTvSeasonF').checked = c.tvSeasonFolders !== false; $('#sTvNaming').value = c.tvNaming || 'standard';
  $('#sTvSpecials').checked = !!c.tvSpecials; $('#sTvUnmonDel').checked = c.tvUnmonitorDeleted !== false; $('#sTvHrs').value = c.tvCheckHours;
  $('#sType').value = c.source.type; typeUi();
  $('#sServer').value = c.source.server; $('#sUser').value = c.source.username; $('#sM3u').value = c.source.m3uUrl;
  $('#sPass').placeholder = c.source.passwordSet ? '(saved, leave blank to keep)' : '';
  $('#sDlDir').value = c.downloadDir; $('#sTmdb').placeholder = c.tmdbKeySet ? '(saved, leave blank to keep)' : '(not set)';
  $('#sTmdb').value = ''; $('#sClearTmdb').checked = false;
  $('#sVodRegion').value = c.vodRegion || 'us'; $('#sVodMain').value = c.vodMainstream || 'mainstream';
  $('#sRelFilter').value = c.releaseFilter || 'studios';
  $('#sRegion').value = c.tmdbRegion || 'US'; $('#sMovieDir').value = c.movieDir || ''; $('#sMovieHrs').value = c.movieCheckHours;
  $('#sTvSizeBox').hidden = c.tvSize === undefined;   // a server from before 2.13.0
  $('#sTvSize').value = c.tvSize || '';
  $('#sShrink').value = String(c.shrinkGB || 0);
  if (!$('#sShrink').value) { $('#sShrink').append(el('option', { value: c.shrinkGB, textContent: `Shrink to about ${c.shrinkGB} GB` })); $('#sShrink').value = String(c.shrinkGB); }
  $('#sDir').value = c.recordDir; $('#sRecQ').value = c.recordQuality; $('#sLiveQ').value = c.liveQuality;
  $('#sPadB').value = c.padBeforeMin; $('#sPadA').value = c.padAfterMin;
  $('#sWebUser').value = c.webUsername || '';
  $('#sWebPw').placeholder = c.webPasswordSet ? '(saved, leave blank to keep)' : 'none (LAN only)';
  $('#sPort').value = c.port; $('#sListen').checked = c.listenAll; $('#sFf').value = c.ffmpegPath; $('#sComm').value = c.commSkip || 'off'; $('#sCs').value = c.comskipPath || ''; $('#sEpg').value = c.epgUrl || '';
  $('#sEnc').replaceChildren(...(sys.encoders.length ? sys.encoders : ['libx264']).map((e) => el('option', { value: e, textContent: e === 'libx264' ? 'libx264 (CPU, best compression)' : e + ' (GPU)' })));
  $('#sEnc').value = c.encoder;
  $('#sys').textContent = sys.ffmpeg ? `✔ ${sys.ffmpeg}` : '✘ ffmpeg not found: install it or set the path above.';
  $('#urls').hidden = Remote.cloud;
  $('#urls').replaceChildren(el('h2', { textContent: 'open on your tesla or phone' }),
    el('div', { className: 'muted', textContent: `At home (same Wi-Fi): http://<this-PC-IP>:${sys.port}/   (this page: ${location.origin})` }),
    el('div', { className: 'muted', textContent: 'Away from home: use the PrimeTV web app (see remote access above). It reaches this server through its tunnel, no password or port forwarding needed.' }));
  paintAbout(sys);
}
const webAppLine = el('div', { className: 'muted' });
const tvAppLine = el('div', { className: 'muted' });
function paintAbout(sys) {
  $('#about').replaceChildren(el('h2', { textContent: 'about primetv' }),
    el('div', { className: 'muted', textContent: `Server: ${sys.serverName}` }),
    el('div', { className: 'muted', textContent: `Version: ${sys.version}` }),
    el('div', { className: 'muted', textContent: `Commit: ${sys.commit}` }),
    el('div', { className: 'muted', textContent: `Environment: ${sys.environment}` }),
    el('div', { className: 'muted', textContent: `Build date: ${sys.buildDate ? new Date(sys.buildDate).toLocaleDateString() : 'development build'}` }),
    webAppLine, tvAppLine);
  // In the web app the page comes from the website, not the PC, and is released separately from the server.
  if (Remote.cloud && !webAppLine.textContent) {
    fetch('/version.json', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).then((v) => {
      if (v && v.version) webAppLine.textContent = `Web app: ${v.version} (${v.commit || '?'}, ${v.buildDate ? new Date(v.buildDate).toLocaleDateString() : '?'})`;
      // The Android TV app: what this TV runs, or where to get it.
      const tv = v && v.tvApp;
      const here = typeof TvMode !== 'undefined' && TvMode.native ? TvMode.appVersion() : '';
      if (here) tvAppLine.textContent = `Android TV app: ${here}${tv && tv.versionName && tv.versionName !== here ? ` (${tv.versionName} available, installs itself)` : ''}`;
      else if (tv && tv.versionName) tvAppLine.textContent = `Android TV app ${tv.versionName}: on the TV, open the Downloader app and enter ${location.host}/tv`;
    }).catch(() => {});
  }
}

/* ---------- remote access: tunnel, cloud link, pairing, members ---------- */
const TUNNEL_STATE = { online: 'online', starting: 'starting…', error: 'problem', off: 'off' };
let rmData = null, rmPoll = null;
function rmFields() {
  const t = $('#rmTunnel').value;
  $('#rmCfToken').hidden = t !== 'cloudflare-token';
  $('#rmPubUrl').hidden = !['cloudflare-token', 'manual'].includes(t);
  $('#rmTsMode').hidden = t !== 'tailscale';
}
$('#rmTunnel').onchange = rmFields;
async function loadRemote(keepForm) {
  clearTimeout(rmPoll);
  let r;
  try { r = await api('/api/remote'); } catch { $('#remotePanel').hidden = true; return; }
  rmData = r;
  $('#remotePanel').hidden = false;
  const t = r.tunnel, c = r.cloud;
  const line = (label, value, bad) => el('div', { className: 'st' + (bad ? ' bad' : '') }, el('span', { className: 'muted', textContent: label }), el('span', { textContent: value }));
  $('#rmStatus').replaceChildren(
    line('Tunnel', `${TUNNEL_STATE[t.state] || t.state}${t.detail ? ' · ' + t.detail : ''}${t.error ? ' · ' + t.error : ''}`, t.state === 'error'),
    t.url ? line('Server address', t.url) : null,
    line('PrimeTV cloud', c.state === 'online' ? `linked · ${c.projectId}` : c.state === 'off' ? (c.error || 'not set up') : `${c.state}${c.error ? ' · ' + c.error : ''}`, c.state === 'error'),
    c.website ? el('div', { className: 'st' }, el('span', { className: 'muted', textContent: 'Web app' }), el('a', { href: c.website, target: '_blank', rel: 'noopener', textContent: c.website })) : null);
  const p = c.pairing;
  $('#rmCode').hidden = !p;
  if (p) {
    const mins = Math.max(0, Math.round((p.expiresAt - Date.now()) / 60000));
    $('#rmCode').replaceChildren(el('b', { textContent: p.code }), el('span', { className: 'muted', textContent: `${p.role} · expires in ${mins} min · enter it at ${c.website || 'the web app'}` }),
      el('button', { type: 'button', textContent: 'cancel code', onclick: async () => { await api('/api/remote/pairing', { method: 'DELETE' }).catch(() => {}); loadRemote(true); } }));
  }
  // Pairing needs the cloud link: say why the button is off, in words, right under it.
  const why = c.state === 'online' ? '' : c.state === 'off' ? (c.error || 'Enter the PrimeTV web app address under connection below.')
    : c.state === 'error' ? c.error : 'Connecting to PrimeTV cloud…';
  $('#rmPair').disabled = c.state !== 'online';
  $('#rmPair').title = why;
  $('#rmPairNote').hidden = !why;
  $('#rmPairNote p').textContent = why ? 'Generate Pairing Code is available once this server is linked to the web app. ' + why : '';
  $('#rmRetry').hidden = c.state === 'off' && !c.website;
  $('#rmMembers').replaceChildren(...(c.members.length ? [el('h2', { textContent: 'paired accounts' })] : []), ...c.members.map((m) => el('div', { className: 'item' },
    el('div', { className: 't' }, el('b', { textContent: m.email || m.name || m.uid }),
      el('div', { className: 'muted', textContent: `${m.role} · paired ${stamp(m.pairedAt)}${m.lastSeen ? ' · last used ' + stamp(m.lastSeen) : ''}${r.you && r.you.uid === m.uid ? ' · you' : ''}` })),
    el('button', { type: 'button', textContent: m.role === 'admin' ? 'make viewer' : 'make admin', onclick: async () => { await api('/api/remote/members/' + encodeURIComponent(m.uid), { method: 'PUT', body: { role: m.role === 'admin' ? 'viewer' : 'admin' } }); loadRemote(true); } }),
    el('button', { type: 'button', textContent: 'remove', onclick: async () => { if (confirm(`Remove ${m.email || m.name || m.uid}? They lose access right away.`)) { await api('/api/remote/members/' + encodeURIComponent(m.uid), { method: 'DELETE' }); loadRemote(true); } } }))));
  if (!keepForm) {
    const s = r.settings;
    $('#rmTunnel').value = s.tunnel; $('#rmUrl').value = s.publicUrl || ''; $('#rmTs').value = s.tailscaleMode || 'funnel';
    $('#rmToken').value = ''; $('#rmToken').placeholder = s.cloudflareTokenSet ? '(saved, leave blank to keep)' : '(not set)'; $('#rmClearToken').checked = false;
    $('#rmName').value = s.serverName || ''; $('#rmName').placeholder = c.name; $('#rmSite').value = s.website || ''; $('#rmSite').placeholder = c.website || 'https://your-project.web.app';
    rmFields();
  }
  // keep the status fresh while the panel is visible and something is changing
  if (view === 'settings' && (t.state === 'starting' || c.state !== 'online' || p)) rmPoll = setTimeout(() => view === 'settings' && loadRemote(true), 4000);
}
$('#rmPair').onclick = async () => {
  try { await api('/api/remote/pairing', { method: 'POST', body: { role: $('#rmRole').value } }); loadRemote(true); }
  catch (e) { toast(e.message, true); }
};
$('#rmRetry').onclick = async () => {
  $('#rmRetry').disabled = true; $('#rmPairNote p').textContent = 'Checking…';
  try { await api('/api/remote/sync', { method: 'POST' }); } catch (e) { toast(e.message, true); }
  $('#rmRetry').disabled = false; loadRemote(true);
};
$('#rmRestart').onclick = async () => { $('#rmMsg').textContent = 'Restarting tunnel…'; try { await api('/api/remote/tunnel/restart', { method: 'POST' }); $('#rmMsg').textContent = ''; } catch (e) { $('#rmMsg').textContent = e.message; } loadRemote(true); };
$('#rmForm').onsubmit = async (e) => {
  e.preventDefault();
  const body = { tunnel: $('#rmTunnel').value, publicUrl: $('#rmUrl').value.trim(), tailscaleMode: $('#rmTs').value,
    serverName: $('#rmName').value.trim(), website: $('#rmSite').value.trim(), clearCloudflareToken: $('#rmClearToken').checked };
  if ($('#rmToken').value.trim()) body.cloudflareToken = $('#rmToken').value.trim();
  // Changing the tunnel from the web app cuts this very connection: warn first.
  if (Remote.cloud && rmData && (body.tunnel !== rmData.settings.tunnel || body.publicUrl !== (rmData.settings.publicUrl || '') || body.website !== (rmData.settings.website || '')) &&
    !confirm('You are connected through this tunnel. Changing it disconnects this page; the web app reconnects once the server has its new address. Continue?')) return;
  $('#rmMsg').textContent = 'Saving…';
  try { await api('/api/remote/settings', { method: 'PUT', body }); $('#rmMsg').textContent = 'Saved.'; } catch (err) { $('#rmMsg').textContent = err.message; }
  loadRemote();
};

/* ---------- updates ---------- */
async function loadUpdate() {
  let u;
  try { u = await api('/api/update'); } catch { $('#updatePanel').hidden = true; return; }
  const adminUser = Remote.role === 'admin';
  $('#updatePanel').hidden = false;
  const when = u.lastCheck ? ` · checked ${stamp(u.lastCheck)}` : '';
  const text = {
    current: `Up to date (version ${u.current})`, checking: 'Checking for updates…', idle: `Version ${u.current}${u.error ? ' · ' + u.error : ''}`,
    available: u.mode === 'auto' ? `Version ${u.latest} is available` : `Version ${u.latest} is available. Download the installer to update this server.`,
    downloading: `Downloading version ${u.latest}… ${u.progress || 0}%`,
    ready: `Version ${u.latest} is ready${u.auto ? (u.busy ? `; installs when idle (waiting: ${u.busy})` : '; installing shortly') : ''}`,
    installing: `Installing version ${u.latest}; the server restarts in a moment`, error: `Update problem: ${u.error}`,
  }[u.state] || u.state;
  $('#upStatus').textContent = text + when;
  $('#upAuto').checked = u.auto; $('#upAuto').disabled = !adminUser || u.mode !== 'auto';
  $('#upAuto').parentElement.hidden = u.mode !== 'auto';
  $('#upCheck').hidden = !adminUser;
  $('#upInstall').hidden = !adminUser || u.mode !== 'auto' || !u.downloaded;
  $('#upDownload').hidden = !(u.mode !== 'auto' && u.available && u.download);
  if (u.download) $('#upDownload').href = u.download;
  if (view === 'settings' && ['checking', 'downloading', 'installing'].includes(u.state)) setTimeout(() => view === 'settings' && loadUpdate(), 3000);
}
$('#upCheck').onclick = async () => { $('#upStatus').textContent = 'Checking for updates…'; try { await api('/api/update/check', { method: 'POST' }); } catch (e) { toast(e.message, true); } loadUpdate(); };
$('#upAuto').onchange = async () => { try { await api('/api/settings', { method: 'PUT', body: { autoUpdate: $('#upAuto').checked } }); } catch (e) { toast(e.message, true); } loadUpdate(); };
$('#upInstall').onclick = async () => {
  try { await api('/api/update/install', { method: 'POST', body: {} }); toast('Installing the update; the server restarts in a moment'); }
  catch (e) {
    if (/^Not now/.test(e.message) && confirm(e.message + '\n\nInstall anyway? This stops what is running.')) {
      try { await api('/api/update/install', { method: 'POST', body: { force: true } }); toast('Installing the update; the server restarts in a moment'); } catch (x) { toast(x.message, true); }
    } else toast(e.message, true);
  }
  loadUpdate();
};
$('#acSwitch').onclick = () => Remote.switchServer();

$('#refresh').onclick = async () => {
  $('#refreshMsg').textContent = 'Saving and loading…';
  try {
    await saveSettings(true);
    const r = await api('/api/refresh', { method: 'POST' });
    $('#refreshMsg').textContent = `✔ ${r.channels} channels in ${r.categories} categories`;
    await loadRail(); dirtyGuide = true; LIB.movies.init = LIB.shows.init = false; TV.loaded = false;   // movie/show lists reload on next visit
  } catch (e) { $('#refreshMsg').textContent = '✘ ' + e.message; }
};
async function saveSettings(quiet) {
  const body = {
    source: { type: $('#sType').value, server: $('#sServer').value.trim(), username: $('#sUser').value.trim(), password: $('#sPass').value, m3uUrl: $('#sM3u').value.trim() },
    downloadDir: $('#sDlDir').value.trim(), tmdbKey: $('#sTmdb').value.trim(), clearTmdbKey: $('#sClearTmdb').checked,
    shrinkGB: +$('#sShrink').value, tvSize: $('#sTvSize').value, kidsMovieDir: $('#sKidsMovieDir').value.trim(), kidsTvDir: $('#sKidsTvDir').value.trim(),
    tvDir: $('#sTvDir').value.trim(), tvSeasonFolders: $('#sTvSeasonF').checked, tvNaming: $('#sTvNaming').value,
    tvMonitor: $('#sTvMonitor').value || 'all', tvNewSeasons: $('#sTvNewSeasons').value || 'all', tvSpecials: $('#sTvSpecials').checked,
    tvUnmonitorDeleted: $('#sTvUnmonDel').checked, tvCheckHours: +$('#sTvHrs').value || 3,
    vodRegion: $('#sVodRegion').value, vodMainstream: $('#sVodMain').value, releaseFilter: $('#sRelFilter').value,
    tmdbRegion: ($('#sRegion').value.trim() || 'US').toUpperCase(), movieDir: $('#sMovieDir').value.trim(), movieCheckHours: +$('#sMovieHrs').value || 3,
    recordDir: $('#sDir').value.trim(), recordQuality: $('#sRecQ').value, liveQuality: $('#sLiveQ').value,
    padBeforeMin: +$('#sPadB').value || 0, padAfterMin: +$('#sPadA').value || 0,
    epgUrl: $('#sEpg').value.trim(), port: +$('#sPort').value, listenAll: $('#sListen').checked, ffmpegPath: $('#sFf').value.trim(), commSkip: $('#sComm').value, comskipPath: $('#sCs').value.trim(), encoder: $('#sEnc').value,
    webUsername: $('#sWebUser').value.trim(), webPassword: $('#sWebPw').value, clearWebPassword: $('#sClearPw').checked,
  };
  const r = await api('/api/settings', { method: 'PUT', body });
  if (!quiet) $('#setMsg').textContent = r.restartNeeded ? 'Saved. Restart the app for port/network changes.' : 'Saved.';
}
$('#setForm').onsubmit = async (e) => { e.preventDefault(); try { await saveSettings(); resetVodViews(); loadSettings(); } catch (err) { $('#setMsg').textContent = err.message; } };

/* ---------- parental controls (settings panel; the PIN dialog and lock button are in browse.js) ---------- */
async function loadParental() {
  let p;
  try { p = await api('/api/parental'); } catch { return; }
  paintParental(p);
  const lv = p.levels.find((l) => l.id === p.level) || p.levels[1];
  $('#pcStatus').textContent = !p.enabled ? 'Off. Turn it on to limit movies and tv shows by rating on every device; the PIN unlocks a device for a while.'
    : `On: ${lv.label.toLowerCase()} (${lv.ratings})${p.blockUnrated ? ', unrated titles hidden' : ''}. This device is ${p.locked ? 'locked' : 'unlocked'}.`
      + (p.ratingsKnown ? '' : ' Add a TMDB key below: without it no title has a known rating, so everything rated is hidden.');
  const adminUser = Remote.role === 'admin';
  $('#pcForm').hidden = !adminUser;
  if (!adminUser) return;
  $('#pcLevel').replaceChildren(...p.levels.map((l) => el('option', { value: l.id, textContent: `${l.label} · ${l.ratings}` })));
  $('#pcOn').checked = p.enabled; $('#pcLevel').value = p.level; $('#pcUnrated').checked = p.blockUnrated; $('#pcHours').value = p.relockHours;
  $('#pcNew').value = ''; $('#pcCur').value = '';
  $('#pcCurL').hidden = !p.pinSet; $('#pcReset').hidden = !p.pinSet; $('#pcLockAll').hidden = !p.enabled;
  $('#pcNew').placeholder = p.pinSet ? 'leave blank to keep' : 'choose a PIN';
}
async function savePc(body, done) {
  $('#pcMsg').textContent = '';
  try {
    const p = await api('/api/parental', { method: 'PUT', body: { pin: $('#pcCur').value, ...body } });
    $('#pcMsg').textContent = done || 'Saved.';
    if (p.locked) Parental.forget();
    resetVodViews(); loadParental();
  } catch (e) { $('#pcMsg').textContent = '✘ ' + e.message; }
}
$('#pcForm').onsubmit = (e) => {
  e.preventDefault();
  savePc({ enabled: $('#pcOn').checked, level: $('#pcLevel').value, blockUnrated: $('#pcUnrated').checked, relockHours: +$('#pcHours').value || 4, newPin: $('#pcNew').value.trim() });
};
$('#pcLockAll').onclick = () => savePc({ lockAll: true }, 'Every device is locked again; each needs the PIN to unlock.');
$('#pcReset').onclick = async () => {
  if (!confirm('Forgot the PIN? This turns parental controls off and clears the PIN. It only works on the server PC itself.')) return;
  try { await api('/api/parental/reset', { method: 'POST' }); Parental.forget(); $('#pcMsg').textContent = 'PIN cleared and parental controls turned off. Choose a new PIN to turn them back on.'; resetVodViews(); loadParental(); }
  catch (e) { $('#pcMsg').textContent = '✘ ' + e.message; }
};

/* ============================================================
   INSTALL AS AN APP (PWA)
   ============================================================ */
let installPrompt = null;
function paintInstall() {
  const installed = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  $('#install').hidden = !!window.desktop || installed;   // nothing to offer inside the desktop app or the installed one
  $('#installBtn').hidden = !installPrompt;
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  $('#installHelp').textContent = installPrompt ? 'Put PrimeTV on this device with its own icon and full screen.'
    : ios ? 'In Safari, tap Share, then “Add to Home Screen”.'
      : window.isSecureContext ? 'Open your browser’s menu and choose “Install app” or “Add to Home screen”.'
        : 'A full install needs an https:// address (see the README). Over plain http, your browser’s “Add to Home screen” makes a shortcut.';
}
addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installPrompt = e; paintInstall(); });
addEventListener('appinstalled', () => { installPrompt = null; $('#install').hidden = true; });
$('#installBtn').onclick = async () => {
  const p = installPrompt;
  if (!p) return;
  installPrompt = null;   // a prompt can be used only once
  p.prompt();
  await p.userChoice;
  paintInstall();
};
paintInstall();
if ('serviceWorker' in navigator && window.isSecureContext && !window.desktop) navigator.serviceWorker.register('/sw.js').catch(() => { /* the app works without it */ });

/* ============================================================
   BOOT
   ============================================================ */
(async () => {
  applyPrefs();
  if (!(await Remote.ready())) return;
  initDays();
  await Promise.all([loadFavs(), loadRail()]);
  const saved = prefs.get('cat', FAV);
  cur.cat = saved === FAV || cats.some((c) => c.name === saved) ? saved : FAV;
  if (cur.cat === FAV && !favs.size && cats[0]) cur.cat = cats[0].name;   // nothing pinned yet: start on a real category
  setTitle(); markRail();
  loadGuide(true); pollStatus(); countWatch();
  setInterval(pollStatus, 5000);
  if (location.hash === '#remote') openRemote();
})();
// Tray menu "Pair a device…" lands here.
function openRemote() { setView('settings'); setTimeout(() => $('#remotePanel').scrollIntoView({ block: 'start' }), 400); }
