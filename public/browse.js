'use strict';
/* PrimeTV movies & tv shows home (Netflix-style): a featured title and rows of posters from /api/vod/browse,
   and parental controls on this device (lock button, PIN dialog).
   Loaded after app.js, vod.js, releases.js and shows.js and shares their helpers ($, el, api, prefs, openSheet, openShowSheet, playVod...). */

/* ---------- parental controls on this device ---------- */
const Parental = {
  info: null,
  locked() { return !!(this.info && this.info.enabled && this.info.locked); },
  forget() { prefs.set('unlock', 'null'); },
};

function paintParental(p) {
  if (!p) return;
  const was = Parental.info;
  Parental.info = p;
  const b = $('#plock');
  b.hidden = !p.enabled;
  b.textContent = p.locked ? '🔒 kids' : '🔓 lock';
  b.title = p.locked ? 'Parental controls are on. Enter the PIN to unlock this device.' : 'Unlocked with the PIN. Tap to lock this device again.';
  b.classList.toggle('on', !!p.locked);
  if (was && (was.locked !== p.locked || was.level !== p.level || was.enabled !== p.enabled)) resetVodViews();
}
async function refreshParental() { try { paintParental(await api('/api/parental')); } catch { /* signed out */ } }

function askPin(why = '') {
  $('#pinHelp').textContent = why || 'Parental controls are on. Enter the PIN to unlock this device for a while.';
  $('#pinErr').textContent = ''; $('#pinIn').value = '';
  $('#pinDlg').hidden = false;
  setTimeout(() => $('#pinIn').focus(), 30);
}
const closePin = () => { $('#pinDlg').hidden = true; };
$('#pinClose').onclick = closePin;
$('#pinDlg').addEventListener('pointerdown', (e) => { if (e.target.id === 'pinDlg') closePin(); });
$('#pinDlg').addEventListener('keydown', (e) => { if (e.key === 'Escape') closePin(); });
$('#pinForm').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const r = await api('/api/parental/unlock', { method: 'POST', body: { pin: $('#pinIn').value.trim() } });
    prefs.set('unlock', JSON.stringify(r));
    closePin();
    toast('Unlocked until ' + clock(r.expiresAt));
    await refreshParental();
    resetVodViews(true);
  } catch (err) { $('#pinErr').textContent = err.message; $('#pinIn').select(); }
};
$('#plock').onclick = async () => {
  if (Parental.locked()) return askPin();
  Parental.forget();
  toast('Locked. Parental controls apply on this device again.');
  await refreshParental();
  resetVodViews(true);
};

// Something changed what may be shown (filters, parental controls): rebuild the movie / tv pages on the next look.
function resetVodViews(now) {
  LIB.movies.init = LIB.shows.init = false;
  for (const v of ['movies', 'shows']) { $(`#${v}Grid`).replaceChildren(); $(`#${v}CatPanel`).hidden = true; }
  HOME.movies.at = HOME.series.at = 0;
  TV.dcStale = true;
  if (now && (view === 'movies' || view === 'shows')) setView(view);
}

/* ---------- the home rows ---------- */
const HOME = { movies: { tok: 0, at: 0 }, series: { tok: 0, at: 0 } };
const HOME_TTL = 60000;   // short: continue watching and parental changes on other devices show up soon
const homeBox = (kind) => $(kind === 'movies' ? '#mvHome' : '#tvHome');

// fresh: reload even if shown a moment ago (the continue-watching row changes after watching).
async function loadHome(kind, fresh) {
  const H = HOME[kind], box = homeBox(kind);
  if (!fresh && H.at && Date.now() - H.at < HOME_TTL && box.children.length) return;
  const tok = ++H.tok;
  if (!box.children.length) box.replaceChildren(homeSearch(kind), el('p', { className: 'muted', textContent: 'Finding what’s popular on your provider… (the first time takes a little while)' }));
  let r;
  try { r = await api('/api/vod/browse?kind=' + kind); }
  catch (e) {
    if (tok === H.tok) box.replaceChildren(homeSearch(kind), el('div', { className: 'panel' }, el('b', { textContent: 'The home page could not load' }), el('div', { className: 'err', textContent: e.message })));
    return;
  }
  if (tok !== H.tok) return;
  H.at = Date.now();
  paintParental(r.parental);
  const kids = [homeSearch(kind)];
  if (r.parental && r.parental.enabled && r.parental.locked) {
    const lv = r.parental.levels.find((l) => l.id === r.parental.level) || {};
    kids.push(el('div', { className: 'kidsbar' }, el('span', { textContent: `🔒 parental controls: ${String(lv.label || '').toLowerCase()} (${lv.ratings || ''})` }),
      el('button', { type: 'button', textContent: 'unlock', onclick: () => askPin() })));
  }
  if (r.needsKey) {
    kids.push(el('div', { className: 'panel' }, el('b', { textContent: 'Connect TMDB for the full home page' }),
      el('div', { className: 'muted', textContent: 'Trending, popular and genre rows, the mainstream filter and parental ratings use TMDB. Create a free account at themoviedb.org, copy the API key and paste it under Settings → movies & tv shows.' }),
      Remote.role === 'admin' ? el('button', { type: 'button', textContent: 'Open Settings', onclick: () => setView('settings') }) : null));
  }
  if (r.hero) kids.push(heroEl(kind, r.hero));
  r.rows.forEach((row) => kids.push(rowEl(kind, row)));
  const hc = r.hiddenCats;
  if (hc && hc.hidden) kids.push(hiddenCatsEl(kind, hc));
  else if (!r.rows.some((row) => row.id !== 'continue')) {
    kids.push(el('div', { className: 'empty' }, el('div', { className: 'big', textContent: r.rows.length ? 'nothing else to show yet' : 'nothing to show yet' }),
      el('p', { textContent: r.parental && r.parental.locked ? 'Parental controls hide everything above this device’s maturity level.'
        : 'None of the popular titles are on your provider, or the region and mainstream filters (Settings → movies & tv shows) leave them out. Browse all lists everything.' })));
  }
  if (!r.needsKey) kids.push(el('p', { className: 'muted tmdbnote', textContent: 'Popularity, posters and ratings from TMDB. Only titles your provider carries are shown. This product uses the TMDB API but is not endorsed or certified by TMDB.' }));
  box.replaceChildren(...kids);
}

// The home page is empty because its categories are hidden: say so, and offer them back.
function hiddenCatsEl(kind, hc) {
  const v = kind === 'movies' ? 'movies' : 'shows', what = kind === 'movies' ? 'movie' : 'tv show', all = hc.hidden === hc.of;
  const admin = Remote.role === 'admin';
  const show = el('button', { type: 'button', className: 'solid', textContent: `show all ${what} categories`, onclick: async () => {
    show.disabled = true;
    try {
      // Adult categories and those the region filter leaves out keep the user's choice.
      const cats = await api(`/api/vod/categories?all=1&kind=${kind}`);
      await api('/api/vod/categories/hidden', { method: 'PUT', body: { kind, hidden: cats.filter((c) => c.hidden && (c.blocked || c.adult)).map((c) => c.name) } });
      resetVodViews(true);
    } catch (e) { toast(e.message, true); show.disabled = false; }
  } });
  return el('div', { className: 'empty' }, el('div', { className: 'big', textContent: all ? `all ${what} categories are hidden` : `${hc.hidden} of ${hc.of} ${what} categories are hidden` }),
    el('p', { textContent: `They hold ${hc.titles.toLocaleString()} titles, so this page has nothing else to show.${admin ? '' : ' An admin can show them again under Browse all → categories.'}` }),
    admin ? el('div', { className: 'row wrap' }, show, el('button', { type: 'button', textContent: 'choose categories', onclick: async () => {
      if (v === 'movies') { mvTab = 'library'; prefs.set('movies.tab2', mvTab); } else { TV.tab = 'library'; prefs.set('tvTab2', TV.tab); }
      setView(v);
      if (!LIB[v].cats) await loadLibCats(v);
      if ($(`#${v}CatPanel`).hidden) toggleCatPanel(v);
    } })) : null);
}

// Search from the home page: jumps to "browse all" with the words filled in.
function homeSearch(kind) {
  const v = kind === 'movies' ? 'movies' : 'shows';
  const q = el('input', { type: 'search', placeholder: kind === 'movies' ? 'search movies' : 'search tv shows', 'aria-label': 'Search' });
  q.onkeydown = (e) => { if (e.key === 'Enter' && q.value.trim()) searchLib(v, q.value.trim()); };
  return el('div', { className: 'libtools hsearch' }, q, el('button', { type: 'button', textContent: 'search', onclick: () => q.value.trim() && searchLib(v, q.value.trim()) }));
}
function searchLib(v, words) {
  $(`#${v}Q`).value = words;
  if (v === 'movies') { mvTab = 'library'; prefs.set('movies.tab2', mvTab); openMovies(); }
  else { TV.tab = 'library'; prefs.set('tvTab2', TV.tab); openShows(); }
  if (LIB[v].init) loadLib(v, true);
}

const cardMeta = (c) => [c.year || '', c.rating ? '★ ' + Number(c.rating).toFixed(1) : ''].filter(Boolean).join(' · ');

function openCard(kind, c) {
  if (kind === 'movies') return openSheet('movies', { id: c.id, name: c.name, logo: c.poster, year: c.year, rating: c.rating, ext: c.ext, overview: c.overview });
  return openShowSheet({ id: c.id, name: c.name, logo: c.poster, year: c.year, rating: c.rating, overview: c.overview });
}
function playCard(kind, c) {
  if (kind === 'movies') return playVod('m-' + c.id, c.ext, c.name);
  return openShowSheet({ id: c.id, name: c.name, logo: c.poster, year: c.year, rating: c.rating, overview: c.overview });   // offers resume / next episode first
}

function heroEl(kind, c) {
  return el('section', { className: 'hero', 'aria-label': 'Featured: ' + c.name },
    c.backdrop ? el('img', { className: 'hero-bg', src: c.backdrop, alt: '', referrerPolicy: 'no-referrer', onerror() { this.remove(); } }) : null,
    el('div', { className: 'hero-txt' },
      el('h2', { textContent: c.name }),
      cardMeta(c) ? el('p', { className: 'hero-meta', textContent: cardMeta(c) }) : null,
      c.overview ? el('p', { className: 'hero-ov', textContent: c.overview }) : null,
      el('div', { className: 'row wrap' },
        el('button', { type: 'button', className: 'solid', textContent: kind === 'movies' ? '▶ play' : '▶ episodes', onclick: () => playCard(kind, c) }),
        el('button', { type: 'button', textContent: 'ⓘ more info', onclick: () => openCard(kind, c) }))));
}

function rowEl(kind, row) {
  const strip = el('div', { className: 'strip' + (row.ranked ? ' ranked' : ''), role: 'list' }, ...row.items.map((c) => tileEl(kind, c, row)));
  const step = (d) => el('button', { type: 'button', className: 'snav ' + (d < 0 ? 'l' : 'r'), tabIndex: -1, 'aria-hidden': 'true', textContent: d < 0 ? '‹' : '›',
    onclick: () => strip.scrollBy({ left: d * strip.clientWidth * 0.85, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }) });
  return el('section', { className: 'hrow', 'aria-label': row.title }, el('h3', { textContent: row.title }), step(-1), strip, step(1));
}

function tileEl(kind, c, row) {
  const po = el('div', { className: 'po' }, el('span', { textContent: c.name }));
  if (c.poster) po.append(el('img', { src: c.poster, loading: 'lazy', alt: '', referrerPolicy: 'no-referrer', onerror() { this.remove(); } }));
  if (c.rank) po.append(el('b', { className: 'rank big', textContent: c.rank }));
  if (c.progress) { const bar = el('i', { className: 'pbar' }); bar.style.setProperty('--p', Math.round(c.progress * 100) + '%'); po.append(bar); }
  const sub = row.id === 'continue' && c.resume ? 'resume ' + c.resume : cardMeta(c);
  const resume = row.id === 'continue';
  const card = el('button', { type: 'button', className: 'card', title: c.name, onclick: () => (resume ? playCard(kind, c) : openCard(kind, c)) }, po,
    el('div', { className: 'ct' }, el('b', { textContent: c.name }), sub ? el('span', { textContent: sub }) : null));
  if (!resume) { card.setAttribute('role', 'listitem'); return card; }
  // Tapping the poster plays right away, so the other choices sit below it (separate stops for a TV remote).
  const box = el('div', { className: 'contcard', role: 'listitem' }, card, el('div', { className: 'contacts' },
    kind === 'movies' ? el('button', { type: 'button', textContent: 'ⓘ', title: 'Info and download', 'aria-label': 'Info: ' + c.name, onclick: () => openCard(kind, c) }) : null,
    el('button', { type: 'button', textContent: '✕', title: 'Remove from continue watching', 'aria-label': `Remove ${c.name} from continue watching`, onclick: async (e) => {
      e.currentTarget.disabled = true;
      const btn = e.currentTarget;
      if (!await dropContinue(kind, c.id, c.name)) { btn.disabled = false; return; }
      const next = box.nextElementSibling || box.previousElementSibling, gone = next ? box : box.closest('.hrow');
      gone.remove();
      if (next) next.querySelector('.contacts button:last-child').focus();
    } })));
  return box;
}

// Take a title out of continue watching on every device. The position is kept for its own page.
async function dropContinue(kind, id, name) {
  try { await api(`/api/continue/${kind}/${encodeURIComponent(id)}`, { method: 'DELETE' }); }
  catch (e) { toast(e.status === 404 ? NEEDS_UPDATE : e.message, true); return false; }
  HOME[kind].at = 0;
  toast(`${name} removed from continue watching`);
  return true;
}

// After watching something, the continue-watching row should show it on the next visit.
const _stopVideoSave = window.saveProgress;
window.saveProgress = () => { _stopVideoSave(); HOME.movies.at = HOME.series.at = 0; };

refreshParental();
