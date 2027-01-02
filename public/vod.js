'use strict';
/* PrimeTV movies, TV shows and downloads. Loaded after app.js and shares its helpers ($, el, api, toast, view, openStage...). */

const money = (n) => (n >= 1e9 ? '$' + (n / 1e9).toFixed(2) + 'B' : n >= 1e6 ? '$' + Math.round(n / 1e6) + 'M' : '$' + Math.round(n / 1e3) + 'K');
const LIB = {
  movies: { kind: 'movies', n: 0, init: false, tok: 0 },
  shows: { kind: 'series', n: 0, init: false, tok: 0 },
};
let libPoll;

async function openLib(v) {
  const L = LIB[v];
  if (L.init) return;
  L.init = true;
  $(`#${v}Sort`).value = prefs.get('sort.' + v, v === 'movies' ? 'boxoffice' : 'added');
  try { await loadLibCats(v); } catch (e) { $(`#${v}Note`).textContent = e.message; L.init = false; return; }
  const reload = () => { prefs.set('sort.' + v, $(`#${v}Sort`).value); loadLib(v, true); };
  $(`#${v}Cat`).onchange = reload; $(`#${v}Sort`).onchange = reload;
  $(`#${v}Cats`).hidden = Remote.role !== 'admin';   // hiding categories changes them for everyone
  $(`#${v}Cats`).onclick = () => toggleCatPanel(v);
  let t; $(`#${v}Q`).oninput = () => { clearTimeout(t); t = setTimeout(reload, 300); };
  $(`#${v}More`).onclick = () => loadLib(v, false);
  loadLib(v, true);
}

// Category dropdown: every category the user has not hidden (all of them, flagged, for the show / hide panel).
async function loadLibCats(v) {
  const L = LIB[v];
  L.cats = (await api(`/api/vod/categories?all=1&kind=${L.kind}`)).sort((a, b) => a.name.localeCompare(b.name));
  const sel = $(`#${v}Cat`), keep = sel.value;
  const shown = L.cats.filter((c) => !c.hidden), hidden = L.cats.length - shown.length;
  sel.replaceChildren(el('option', { value: '', textContent: hidden ? `all categories (${hidden} hidden)` : 'all categories' }),
    ...shown.map((c) => el('option', { value: c.name, textContent: `${c.name} (${c.count})` })));
  sel.value = shown.some((c) => c.name === keep) ? keep : '';
}

// Show / hide categories on the movies or tv shows page. Hidden ones drop out of browsing, search and discovery;
// picking one from the dropdown still works until it is hidden.
function toggleCatPanel(v) {
  const L = LIB[v], panel = $(`#${v}CatPanel`), btn = $(`#${v}Cats`);
  if (!panel.hidden) { panel.hidden = true; btn.setAttribute('aria-expanded', 'false'); return; }
  const filter = el('input', { type: 'search', placeholder: 'filter categories', 'aria-label': 'Filter categories' });
  const list = el('div', { className: 'catlist' }), summary = el('p', { className: 'muted' });
  let saving = Promise.resolve(), allHidden = false;
  const save = () => {
    const hidden = L.cats.filter((c) => c.hidden).map((c) => c.name);
    summary.textContent = `${L.cats.length - hidden.length} of ${L.cats.length} categories shown`;
    saving = saving.then(() => api('/api/vod/categories/hidden', { method: 'PUT', body: { kind: L.kind, hidden } }))
      .then(() => loadLibCats(v)).then(() => { loadLib(v, true); if (v === 'shows') TV.dcStale = true; })
      .catch((e) => toast(e.message, true));
  };
  const REGION = { foreign: 'not American', english: 'UK / CA / AU', us: 'American' };
  const render = () => {
    const f = filter.value.toLowerCase();
    list.replaceChildren(...L.cats.filter((c) => c.name.toLowerCase().includes(f)).map((c) => {
      const cb = el('input', { type: 'checkbox', checked: !c.hidden, onchange: () => { c.hidden = !cb.checked; save(); } });
      const tag = c.blocked ? 'filtered: ' + (REGION[c.region] || 'region') : REGION[c.region] || '';
      return el('label', { className: c.blocked ? 'blocked' : '', title: c.blocked ? 'Left out by the region filter (Settings → movies & tv shows)' : '' }, cb, el('span', { textContent: c.name }),
        tag ? el('em', { className: 'rg ' + (c.region || ''), textContent: tag }) : null, el('small', { textContent: c.count }));
    }));
  };
  // One tap: hide every category whose name says it is not from the United States.
  const hideForeign = el('button', { type: 'button', textContent: 'hide non-American', title: 'Hide every category named for another country or language', onclick: () => {
    const n = L.cats.filter((c) => (c.region === 'foreign' || c.region === 'english') && !c.hidden).length;
    L.cats.forEach((c) => { if (c.region === 'foreign' || c.region === 'english') c.hidden = true; });
    render(); save(); toast(n ? `${n} non-American ${n === 1 ? 'category' : 'categories'} hidden` : 'No other non-American categories found');
  } });
  const bulk = (hide) => el('button', { type: 'button', textContent: hide ? 'hide all' : 'show all', onclick: () => {
    const f = filter.value.toLowerCase();
    const was = L.cats.map((c) => c.hidden);
    L.cats.forEach((c) => { if (c.name.toLowerCase().includes(f)) c.hidden = hide; });
    // Hiding everything also empties Home and Discover: make sure that is what was meant.
    if (hide && L.cats.every((c) => c.hidden) && !allHidden) {
      L.cats.forEach((c, i) => { c.hidden = was[i]; });
      allHidden = true;
      summary.textContent = 'This hides every category, which also empties Home and Discover. Tap “hide all” again to do it, or type in the filter to hide only some.';
      return;
    }
    allHidden = false;
    render(); save();
  } });
  filter.oninput = render;
  summary.textContent = `${L.cats.filter((c) => !c.hidden).length} of ${L.cats.length} categories shown · untick to hide`;
  panel.replaceChildren(el('div', { className: 'row wrap' }, filter, bulk(false), bulk(true), hideForeign), summary, list);
  render();
  panel.hidden = false; btn.setAttribute('aria-expanded', 'true');
}

// reset: start over; keep: refresh what is already shown in place (used while box-office numbers arrive)
async function loadLib(v, reset, keep) {
  const L = LIB[v], PAGE = 60, tok = ++L.tok;
  clearTimeout(libPoll);
  const offset = reset || keep ? 0 : L.n;
  const limit = keep ? Math.max(L.n, PAGE) : PAGE;
  const words = $(`#${v}Q`).value.trim();
  if (words !== L.words) { L.words = words; L.unfiltered = false; }
  const qs = `kind=${L.kind}&sort=${$(`#${v}Sort`).value}&cat=${encodeURIComponent($(`#${v}Cat`).value)}&q=${encodeURIComponent(words)}&offset=${offset}&limit=${limit}${L.unfiltered ? '&unfiltered=1' : ''}`;
  let r;
  try { r = await api('/api/vod/items?' + qs); } catch (e) { $(`#${v}Note`).textContent = e.message; return; }
  if (tok !== L.tok) return;
  const grid = $(`#${v}Grid`);
  if (keep) refreshCards(v, grid, r.items);
  else { if (reset) grid.replaceChildren(); grid.append(...r.items.map((it) => libCard(v, it))); }
  L.n = (reset || keep ? 0 : L.n) + r.items.length;
  $(`#${v}More`).hidden = L.n >= r.total;
  if (!r.total) {
    const box = el('div', { className: 'empty' }, el('div', { className: 'big', textContent: r.checking ? 'checking titles…' : 'nothing found' }));
    grid.replaceChildren(box);
    if (words && !r.checking) emptySearch(v, words, r, box, () => tok === L.tok);
  }
  let note = `${r.total} ${v === 'movies' ? (r.total === 1 ? 'movie' : 'movies') : (r.total === 1 ? 'show' : 'shows')}`;
  let poll = 0;
  if (r.checking) { note += ` · checking ${r.checking} more against TMDB (mainstream / parental filters)…`; poll = 4000; }
  const bo = r.boxoffice;
  if (bo && $(`#${v}Sort`).value === 'boxoffice') {
    if (!bo.enabled) note += ' · add a TMDB API key in Settings to rank by box office (showing by rating for now)';
    else if (bo.pending) { note += ` · looking up box office numbers for ${bo.pending} of these…`; poll = 3500; }
    else if (bo.lastError) note += ' · box office lookup problem: ' + bo.lastError;
  }
  $(`#${v}Note`).textContent = note;
  if (r.total && r.filtered) {
    $(`#${v}Note`).append(` · ${r.filtered} more in hidden or adult categories, or left out by your region filter `, showFiltered(v, r.filtered));
  }
  if (poll) libPoll = setTimeout(() => view === v && loadLib(v, false, true), poll);
}

const showFiltered = (v, n) => el('button', { type: 'button', textContent: n === 1 ? 'show it' : 'show them', onclick: () => { LIB[v].unfiltered = true; loadLib(v, true); } });

// A search that lists nothing says why: matches the filters left out, or the title being on the other page.
async function emptySearch(v, words, r, box, current) {
  if (r.filtered) {
    const one = r.filtered === 1;
    box.append(el('p', { textContent: `${r.filtered} ${one ? 'match is' : 'matches are'} in a hidden or adult category, or left out by your region filter.` }),
      showFiltered(v, r.filtered));
  }
  const other = v === 'movies' ? 'shows' : 'movies', name = other === 'movies' ? 'movies' : 'tv shows';
  const o = await api(`/api/vod/items?kind=${LIB[other].kind}&limit=1&q=${encodeURIComponent(words)}`).catch(() => null);
  if (!current()) return;
  const n = o ? o.total + (o.filtered || 0) : 0;
  if (n) box.append(el('p', { textContent: `${n} ${n === 1 ? 'match' : 'matches'} in ${name}.` }),
    el('button', { type: 'button', textContent: `search ${name}`, onclick: () => { setView(other); searchLib(other, words); } }));
  else if (!r.filtered) box.append(el('p', { textContent: 'Your provider does not list a title with that name.' }));
}

// Refresh in place: cards that did not change stay the same elements, so posters do not reload and taps, focus
// and the scroll position survive.
function refreshCards(v, grid, items) {
  const old = new Map([...grid.children].map((c) => [c.dataset.k, c]));
  const next = items.map((it) => old.get(cardKey(it)) || libCard(v, it));
  if (next.length === grid.children.length && next.every((c, i) => c === grid.children[i])) return;
  const focused = grid.contains(document.activeElement) ? document.activeElement : null;
  grid.replaceChildren(...next);
  if (focused && focused.isConnected) focused.focus({ preventScroll: true });
}
const cardKey = (it) => it.id + '|' + (it.gross || '');

function libCard(v, it) {
  const po = el('div', { className: 'po' }, el('span', { textContent: it.name }));
  if (it.logo) po.append(el('img', { src: it.logo, loading: 'lazy', alt: '', referrerPolicy: 'no-referrer', onerror() { this.remove(); } }));
  const sub = [it.year || '', it.rating ? '★ ' + it.rating.toFixed(1) : ''].filter(Boolean).join(' · ');
  return el('button', { type: 'button', className: 'card', title: it.name, 'data-k': cardKey(it), onclick: () => openSheet(v, it) }, po,
    el('div', { className: 'ct' }, el('b', { textContent: it.name }), sub ? el('span', { textContent: sub }) : null,
      it.gross ? el('span', { className: 'gross', textContent: money(it.gross) + ' box office' }) : null));
}

let sheetTok = 0;
const sheetClose = () => { sheetTok++; $('#sheet').hidden = true; };
$('#shClose').onclick = sheetClose;
$('#sheet').addEventListener('pointerdown', (e) => { if (e.target.id === 'sheet') sheetClose(); });

// Open the info panel with what is already known; the caller fills in the rest as it arrives.
// Returns a check that is false once the panel was closed or reused.
function showSheet(title, { poster = '', meta = [], plot = '', actions = [] } = {}) {
  const tok = ++sheetTok;
  $('#shTitle').textContent = title;
  $('#shTagline').textContent = '';
  sheetPoster(poster);
  $('#shMeta').textContent = meta.filter(Boolean).join(' · ');
  $('#shActions').replaceChildren(...actions);
  $('#shKids').replaceChildren(); $('#shSize').replaceChildren();
  $('#shPlot').textContent = plot;
  $('#shFacts').replaceChildren(); $('#shBody').replaceChildren();
  $('#sheet').hidden = false;
  $('#sheet .sh-in').scrollTop = 0;
  return () => tok === sheetTok;
}
function sheetPoster(src) {
  const img = $('#shPoster');
  img.hidden = !src;
  if (!src) return img.removeAttribute('src');
  img.onerror = () => { img.hidden = true; };
  img.src = src;
}
function sheetFacts(pairs) {
  $('#shFacts').replaceChildren(...pairs.filter(([, v]) => v).flatMap(([k, v]) => [el('dt', { textContent: k }), el('dd', {}, v)]));
}
const runtime = (min) => (min ? (min >= 60 ? `${Math.floor(min / 60)}h ` : '') + `${min % 60}m` : '');
const trailerLink = (url) => (url ? el('a', { href: url, target: '_blank', rel: 'noopener noreferrer', textContent: 'watch on YouTube' }) : '');

/* ---------- kids or not: which folder a title is saved in ---------- */
// The "save in" choice on an info panel. st: { kids: the user's choice (undefined = go with the suggestion), aud: the
// server's suggestion, off: no choice to offer }. onPick saves a change right away (monitored shows, watchlist).
function kidsChooser(kind, st, onPick) {
  const note = el('small', { className: 'muted' });
  const paint = () => {
    const cur = st.kids ?? (st.aud ? st.aud.kids : undefined);
    btns.forEach((b, i) => { const on = cur === !!i; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); });
    note.textContent = !st.aud ? 'checking who it’s for…' : (st.aud.kids ? 'Suggested: kids. ' : '') + (st.aud.reason || 'No age rating found.');
    box.hidden = !!st.off;
  };
  const btns = (kind === 'movies' ? ['Movies', 'Kids Movies'] : ['TV Shows', 'Kids TV Shows']).map((textContent, i) => el('button', { type: 'button', textContent, onclick: async () => {
    const before = st.kids;
    st.kids = !!i; paint();
    if (!onPick) return;
    try { await onPick(st.kids); } catch (e) { st.kids = before; paint(); toast(e.message, true); }
  } }));
  const box = el('div', { className: 'kidpick', role: 'group', 'aria-label': 'Save in' }, el('span', { textContent: 'save in' }), ...btns, note);
  box.paint = paint;
  paint();
  return box;
}
// Ask the server who a provider title is for, and show the choice once the panel is up.
function askKids(kind, id, st, onPick) {
  if (Parental.locked()) return;
  const box = kidsChooser(kind, st, onPick);
  $('#shKids').replaceChildren(box);
  api(`/api/vod/audience?kind=${kind}&id=${encodeURIComponent(id)}`)
    .then((a) => { st.aud = a; }, (e) => { if (e.status === 404) st.off = true; else st.aud = { kids: false, reason: '' }; })   // 404: a server from before 2.8.0
    .then(box.paint);
}

async function queue(body, what) {
  try {
    const r = await api('/api/downloads', { method: 'POST', body });
    if (r.jobs && r.jobs.every((j) => j.status === 'done')) return toast(`Nothing to download: ${what} is ${r.jobs[0].note || 'already downloaded'}`);
    toast(`${r.queued} ${r.queued === 1 ? 'download' : 'downloads'} queued${r.kids ? ' in the kids folder' : ''}: ${what}`);
  } catch (e) { toast(e.message, true); }
}

function openSheet(v, it) {
  const meta = [it.year || '', it.rating ? '★ ' + it.rating.toFixed(1) : '', it.gross ? money(it.gross) + ' worldwide box office' : ''];
  return v === 'movies' ? openMovieSheet(it, meta) : openShowSheet(it, meta);
}

/* ---------- a bad download: fetch this or another copy of the movie instead ---------- */
const NEEDS_UPDATE = 'PrimeTV Server on your PC needs an update for this (Settings → updates).';   // the web app can be newer than the server
function copyQuality(q) {
  const res = q.height || q.width ? (q.width >= 3000 || q.height >= 1700 ? '4K' : q.width >= 1800 || q.height >= 1000 ? '1080p' : q.width >= 1200 || q.height >= 700 ? '720p' : 'low resolution') : '';
  return [res && `${res} (${q.width}×${q.height})`, q.kbps ? (q.kbps / 1000).toFixed(1) + ' Mbps' : ''].filter(Boolean).join(' · ');
}
async function openCopies(it, current, done) {
  const box = el('div', { className: 'season copies' }, el('div', { className: 'sh' }, el('div', { className: 'st' }, el('b', { textContent: 'Replace your copy' }), el('small', { textContent: 'looking for copies on your provider…' }))));
  $('#shBody').replaceChildren(box);
  const say = (t) => { box.querySelector('small').textContent = t; };
  let r;
  try { r = await api(`/api/vod/movie/${encodeURIComponent(it.id)}/copies`); } catch (e) { if (current()) say(e.status === 404 ? NEEDS_UPDATE : e.message); return; }
  if (!current()) return;
  say((r.copies.length > 1 ? 'Pick a copy to download. ' : 'Your provider has only this copy. Downloading it again helps when the file is damaged, not when the picture itself is poor. ')
    + `The file you have now (${r.files.join(', ')}) is deleted once the new one has arrived.`);
  const full = el('input', { type: 'checkbox' });
  const rows = r.copies.map((c) => {
    const info = el('small', { className: 'muted' });
    const base = [c.cat, c.ext.toUpperCase(), c.current ? 'the copy you have now' : '', c.lowQuality ? '⚠ filmed in a theater' : ''].filter(Boolean).join(' · ');
    info.textContent = base;
    const btn = el('button', { type: 'button', textContent: c.current ? '⬇ get it again' : '⬇ get this one', 'aria-label': `Download ${c.name} instead`, onclick: async () => {
      btn.disabled = true;
      try {
        await api(`/api/vod/movie/${encodeURIComponent(it.id)}/replace`, { method: 'POST', body: { copy: c.id, full: full.checked } });
        toast(`Downloading a new copy of ${it.name}`);
        if (current()) { box.remove(); $('#sheet .sh-in').scrollTop = 0; $('#shActions button')?.focus(); done(); }
      } catch (e) { toast(e.message, true); btn.disabled = false; }
    } });
    return { c, info, base, row: el('div', { className: 'ep' }, el('div', { className: 'cp' }, el('b', { textContent: c.name }), info), btn) };
  });
  box.append(...rows.map((x) => x.row));
  if (r.shrinkGB) box.append(el('label', { className: 'ep' }, full, el('span', { textContent: `keep the original quality (don’t shrink it to ${r.shrinkGB} GB)` })));
  box.scrollIntoView({ block: 'nearest' });
  rows[0].row.querySelector('button').focus({ preventScroll: true });
  // One at a time: providers limit how much they answer at once.
  for (const x of rows) {
    const q = await api(`/api/vod/movie/${encodeURIComponent(x.c.id)}/quality`).catch(() => null);
    if (!current() || !box.isConnected) return;
    const t = q && copyQuality(q);
    if (t) x.info.textContent = `${t} · ${x.base}`;
  }
}

/* ---------- a movie: play or resume, watched mark, download status (the show panel for a single film) ---------- */
let movieTimer = 0;
async function openMovieSheet(it, meta) {
  clearTimeout(movieTimer);
  const key = 'm-' + it.id;
  let p = null, d = {};
  const kid = {};   // saved with the kids movies or not
  const current = showSheet(it.name, { poster: it.logo, meta, plot: it.overview || 'loading movie info…' });
  askKids('movies', it.id, kid);
  const renderActions = () => {
    const kids = Parental.locked();   // downloads need the PIN
    const local = d.playable && !kids ? `/dl?f=${encodeURIComponent(d.file)}` : null;
    const partial = p && !p.watched && p.pos >= 15;
    const watched = !!(p && p.watched);
    // Only files the browser plays as they are can jump to where you left off; converted ones start over.
    const resumes = partial && (local || /^(mp4|m4v|webm)$/i.test(it.ext || ''));
    const focus = $('#shActions').contains(document.activeElement) ? [...$('#shActions').children].indexOf(document.activeElement) : -1;
    $('#shActions').replaceChildren(...[
      el('button', { type: 'button', className: 'solid', textContent: resumes ? `▶ resume at ${hms(p.pos)}` : watched ? '▶ watch again' : '▶ watch now',
        onclick: () => { sheetClose(); playVod(key, it.ext, it.name, [], { local }); } }),
      kids ? null : d.status === 'downloaded' ? el('button', { type: 'button', disabled: true, textContent: '✓ downloaded', title: d.error ? 'The new copy failed: ' + d.error : '' })
        : d.status === 'queued' || d.status === 'downloading' ? el('button', { type: 'button', textContent: d.status === 'queued' ? '⏳ queued' : `⬇ downloading ${Math.floor((d.progress || 0) * 100)}%`, title: 'Open downloads', onclick: () => { sheetClose(); setView('downloads'); } })
          : el('button', { type: 'button', textContent: d.status === 'failed' ? '⬇ try the download again' : '⬇ download', title: d.error || '', onclick: async () => { await queue({ type: 'movie', id: it.id, kids: kid.kids }, it.name); refresh(); } }),
      ...(!kids && d.status === 'downloaded' && d.files ? [
        el('button', { type: 'button', textContent: '↻ replace copy', title: 'Bad quality? Download this or another copy instead', onclick: () => openCopies(it, current, refresh) }),
        el('button', { type: 'button', textContent: '🗑 delete download', onclick: async () => {
          if (!confirm(`Delete the downloaded copy of ${it.name}?\n\n${d.files.map((f) => `${f.name} (${fmtSize(f.size)})`).join('\n')}`)) return;
          try { await api(`/api/vod/movie/${encodeURIComponent(it.id)}/download`, { method: 'DELETE' }); toast(`Deleted the download of ${it.name}`); $('#shBody').replaceChildren(); } catch (e) { toast(e.message, true); }
          if (current()) refresh();
        } })] : []),
      partial && !p.off ? el('button', { type: 'button', textContent: '✕ remove from continue watching', onclick: async () => { if (await dropContinue('movies', it.id, it.name) && current()) { refresh(); if (view === 'movies' && mvTab === 'home') loadHome('movies', true); } } }) : null,
      el('button', { type: 'button', className: watched ? 'on' : '', 'aria-pressed': watched, textContent: watched ? '✓ watched' : '○ mark watched', onclick: async () => {
        try { p = await api('/api/progress/' + key, { method: 'PUT', body: { pos: 0, dur: (p && p.dur) || 0, watched: !watched } }); HOME.movies.at = 0; } catch (e) { toast(e.message, true); }
        if (current()) refresh();
      } }),
    ].filter(Boolean));
    if (focus >= 0) $('#shActions').children[focus]?.focus();
  };
  const load = async () => {
    const [m, pr] = await Promise.all([api('/api/vod/movie/' + encodeURIComponent(it.id)), api('/api/progress?keys=' + key).catch(() => ({}))]);
    if (!current()) return null;
    d = m.download || {}; p = pr[key] || null;
    renderActions();
    clearTimeout(movieTimer);
    if (d.status === 'queued' || d.status === 'downloading') movieTimer = setTimeout(() => current() && refresh(), 3000);
    return m;
  };
  const refresh = () => load().catch(() => {});
  renderActions();
  let m;
  try { m = await load(); }
  catch (e) { if (current()) $('#shPlot').textContent = 'Movie info is unavailable: ' + e.message; return; }
  if (!m) return;
  if (m.poster) sheetPoster(m.poster);
  $('#shTagline').textContent = m.tagline;
  $('#shMeta').textContent = [m.year || '', m.certification, runtime(m.runtime), m.rating ? '★ ' + m.rating.toFixed(1) : ''].filter(Boolean).join(' · ');
  $('#shPlot').textContent = m.plot || it.overview || 'No description available.';
  sheetFacts([...(it.facts || []), ['Genre', m.genres], ['Director', m.director], ['Cast', m.cast], ['Box office', m.gross ? money(m.gross) + ' worldwide' : ''],
    ['Category', m.category], ['Your copy', `${m.providerName} (${m.ext.toUpperCase()})`], ['Trailer', trailerLink(m.trailer)]]);
}

/* ---------- file sizes: for new episodes, and for files you already have ---------- */
// What "as in Settings" comes down to. sizes: from the server (missing before 2.13.0).
const sizeDefault = (sizes) => `As in Settings (${sizes.tv === 'original' ? 'original size' : sizes.tv ? sizes.levels[sizes.tv].toLowerCase() : sizes.shrinkGB ? `shrink above ${sizes.shrinkGB} GB` : 'original size'})`;
// A small form that shrinks files already on disk. scopes: [{ label, body }], body = what to send the server.
function shrinkPanel(sizes, scopes, close) {
  const what = el('select', { 'aria-label': 'Which files' }, ...scopes.map((s, i) => el('option', { value: i, textContent: s.label })));
  const last = prefs.get('shrinkTo', 'medium');
  const size = el('select', { 'aria-label': 'Make them' }, ...Object.entries(sizes.levels).map(([value, textContent]) => el('option', { value, textContent, selected: value === last })));
  const sum = el('p', { role: 'status' });
  const go = el('button', { type: 'button', className: 'solid', textContent: 'start', disabled: true });
  const n = (k, word = 'file') => `${k} ${word}${k === 1 ? '' : 's'}`;
  let tok = 0, est = null;
  const ask = (dry) => api('/api/downloads/shrink', { method: 'POST', body: { ...scopes[what.value].body, size: size.value, dry } });
  const estimate = async () => {
    const mine = ++tok;
    go.disabled = true; est = null;
    sum.className = 'muted'; sum.textContent = 'Checking how long each file runs… (many files take a little while)';
    try {
      const r = await ask(true);
      if (mine !== tok) return;
      est = r;
      const rest = [r.small ? `${n(r.small)} already that small` : '', r.unreadable ? `${n(r.unreadable)} could not be read` : '', r.busy ? `${n(r.busy)} busy` : ''].filter(Boolean).join(' · ');
      sum.className = '';
      sum.replaceChildren(r.files ? el('b', { textContent: `${n(r.files)}: ${fmtSize(r.before)} → about ${fmtSize(r.after)}` }) : 'Nothing here to make smaller.', rest ? el('span', { className: 'muted', textContent: ` (${rest})` }) : '');
      go.disabled = !r.files;
    } catch (e) { if (mine === tok) { sum.className = 'err'; sum.textContent = e.message; } }
  };
  what.onchange = estimate;
  size.onchange = () => { prefs.set('shrinkTo', size.value); estimate(); };
  go.onclick = async () => {
    if (!est || !confirm(`Shrink ${n(est.files)} from ${fmtSize(est.before)} to about ${fmtSize(est.after)}?\n\nEach original is deleted once its smaller copy is ready. This cannot be undone.`)) return;
    go.disabled = true;
    try { const r = await ask(false); toast(`${n(r.queued)} waiting to shrink. Follow it under Downloads.`); close(true); }
    catch (e) { toast(e.message, true); go.disabled = false; }
  };
  estimate();
  return el('div', { className: 'panel monpanel shrinkpanel' },
    scopes.length > 1 ? el('label', {}, 'Which files', what) : el('b', { textContent: scopes[0].label }),
    el('label', {}, 'Make them', size), sum,
    el('p', { className: 'muted', textContent: 'Files are re-encoded to MP4 one at a time in the background, which can take hours for many files. An original is deleted only after its smaller copy has been checked.' }),
    el('div', { className: 'row' }, go, el('button', { type: 'button', textContent: 'cancel', onclick: () => close(false) })));
}

/* ---------- downloads ---------- */
let dlTimer, dlSig = '';
const DL_ORDER = { downloading: 0, shrinking: 1, queued: 2, 'shrink-queued': 3, failed: 4, done: 5, cancelled: 6 };
const percent = (j) => (j.status === 'shrinking' ? j.progress * 100 : j.total ? Math.min(100, j.bytes / j.total * 100) : 0);
function dlInfo(j) {
  const size = `${fmtSize(j.bytes)}${j.total ? ' of ' + fmtSize(j.total) : ''}`;
  const from = j.watchlist ? 'watchlist · ' : j.origin === 'shows' ? 'monitored show · ' : '';
  if (j.status === 'downloading') return `${from}downloading ${j.total ? Math.floor(percent(j)) + '% · ' : ''}${size}`;
  if (j.status === 'queued') return from + 'waiting in the queue';
  if (j.status === 'shrink-queued') return `downloaded (${fmtSize(j.bytes)}) · waiting to shrink`;
  if (j.status === 'shrinking') return `shrinking ${Math.floor(percent(j))}% · this can take a while`;
  if (j.status === 'failed') return from + j.error;
  return j.note || j.status + (j.status === 'done' ? ' · ' + fmtSize(j.bytes) : '');
}
const dlButton = (textContent, fn, className = '') => el('button', { type: 'button', textContent, className, onclick: async () => {
  try { await fn(); } catch (e) { toast(e.message, true); }
  dlSig = ''; loadDownloads();
} });
let dlPanel = null;   // the open "make files smaller" form
function openShrink(sizes, scopes) {
  dlPanel = shrinkPanel(sizes, scopes, () => { dlPanel = null; dlSig = ''; loadDownloads(); });
  $('#dlShrink').replaceChildren(dlPanel);
  dlPanel.scrollIntoView({ block: 'nearest' });
}
// Everything, all shows, all movies, then each show (the two first parts of a name are its folder and the show).
function shrinkScopes(files) {
  const shows = new Map(), tops = new Set();
  for (const f of files) {
    const [top, name, ...rest] = f.rel.split('/');
    tops.add(top);
    if (/^(Kids )?TV Shows$/.test(top) && rest.length) shows.set(`${top}/${name}`, name + (top.startsWith('Kids') ? ' (kids)' : ''));
  }
  const all = (label, names) => (names.some((x) => tops.has(x)) ? [{ label, body: { under: names } }] : []);
  return [...all('All TV shows', ['TV Shows', 'Kids TV Shows']), ...all('All movies', ['Movies', 'Kids Movies']), { label: 'Everything downloaded', body: { under: [''] } },
    ...[...shows].sort((a, b) => a[1].localeCompare(b[1])).map(([dir, label]) => ({ label, body: { under: [dir] } }))];
}
const post = (url, body) => api(url, { method: 'POST', body });

function dlRow(j) {
  const busy = j.status === 'downloading' || j.status === 'shrinking';
  const waiting = j.status === 'queued' || j.status === 'shrink-queued';
  const acts = [];
  if (j.watchlist) {
    if (j.status === 'failed') acts.push(dlButton('retry', () => post(`/api/watchlist/${j.tmdbId}/retry`)));
    acts.push(dlButton('cancel', async () => { if (confirm(`Cancel and remove “${j.title}” from your watchlist?`)) await api('/api/watchlist/' + j.tmdbId, { method: 'DELETE' }); }));
  } else {
    if (j.status === 'failed') acts.push(dlButton('retry', () => post(`/api/downloads/${j.id}/retry`)));
    if (busy || waiting) acts.push(dlButton(j.status.startsWith('shrink') ? 'keep original' : 'cancel', () => post(`/api/downloads/${j.id}/cancel`)));
  }
  const bar = el('div', { className: 'bar-t' }, el('i'));
  bar.firstChild.style.setProperty('--p', percent(j) + '%');
  const row = el('div', { className: 'item' },
    el('div', { className: 't' }, el('b', { textContent: j.title }),
      el('div', { className: 'info ' + (j.status === 'failed' ? 'err' : 'muted'), textContent: dlInfo(j) }), busy ? bar : null),
    ...acts);
  row.dataset.job = j.id;
  return row;
}

async function loadDownloads() {
  clearTimeout(dlTimer);
  let d;
  try { d = await api('/api/downloads'); } catch { if (view === 'downloads') dlTimer = setTimeout(loadDownloads, 5000); return; }
  const watched = (d.watch || []).map((w) => ({
    id: 'w' + w.tmdbId, tmdbId: w.tmdbId, watchlist: true, title: w.title + (w.year ? ` (${w.year})` : ''), status: w.status, bytes: w.bytes || 0, total: w.total || 0, error: w.error,
  }));
  // In progress and waiting first, in the order they will run; then problems and finished ones, newest first.
  const running = (j) => DL_ORDER[j.status] <= 3;
  const queueList = [...d.jobs.filter(running).reverse(), ...watched, ...d.jobs.filter((j) => !running(j))]
    .sort((a, b) => DL_ORDER[a.status] - DL_ORDER[b.status]);
  const active = queueList.some(running);
  $('#dlSpace').textContent = d.free == null ? '' : d.freeTv != null && Math.abs(d.freeTv - d.free) > 1e8
    ? `${fmtSize(d.free)} free for movies · ${fmtSize(d.freeTv)} free for tv shows` : `${fmtSize(d.free)} free on the download drive`;
  // Rebuild only when something starts, stops or disappears; otherwise just update the numbers so taps are not lost.
  const sig = JSON.stringify([queueList.map((j) => [j.id, j.status]), d.partials, d.files.map((f) => [f.rel, f.size, f.shrinkable, f.movie])]);
  if (sig === dlSig && $('#dlJobs').children.length) {
    for (const j of queueList) {
      const row = document.querySelector(`[data-job="${j.id}"]`);
      if (!row) continue;
      row.querySelector('.info').textContent = dlInfo(j);
      row.querySelector('.bar-t i')?.style.setProperty('--p', percent(j) + '%');
    }
  } else {
    dlSig = sig;
    renderDownloads(d, queueList);
  }
  if (view === 'downloads') dlTimer = setTimeout(loadDownloads, active ? 1500 : 8000);
}

// From the list of files: the movie's own panel, with the copies open.
async function replaceFile(f) {
  const it = { id: f.movie, name: f.name.replace(/\.[^.]+$/, '') };
  const opened = openMovieSheet(it, []), tok = sheetTok, current = () => tok === sheetTok;
  openCopies(it, current, () => { if (current()) { sheetClose(); dlSig = ''; loadDownloads(); } });
  await opened;
}

function renderDownloads(d, queueList) {
  $('#dlJobs').replaceChildren(...(queueList.length ? queueList.map(dlRow)
    : [el('div', { className: 'empty' }, el('div', { className: 'big', textContent: 'no downloads yet' }), el('p', { textContent: 'Open a movie or show and tap download.' }))]));
  const partials = d.partials || [];
  $('#dlPartialBox').hidden = !partials.length;
  $('#dlPartials').replaceChildren(...partials.map((f) => el('div', { className: 'item' },
    el('div', { className: 't' }, el('b', { textContent: f.name }), el('div', { className: 'muted', textContent: `${fmtSize(f.size)} saved so far · ${stamp(f.mtime)}` })),
    f.resumable ? dlButton('resume', () => post('/api/downloads/partial/resume', { f: f.rel }), 'solid') : null,
    dlButton('delete', async () => { if (confirm(`Delete the unfinished download of ${f.name}?`)) await api('/api/downloads/partial?f=' + encodeURIComponent(f.rel), { method: 'DELETE' }); }))));
  const url = (f, dl) => (dl ? media : (x) => x)(`/dl?f=${encodeURIComponent(f.rel)}${dl ? '&download=1' : ''}`);   // players get media() in attach()
  const shrinking = new Set(d.jobs.filter((j) => j.status.startsWith('shrink')).map((j) => j.rel.replace(/\\/g, '/')));
  // Servers before 2.13.0 only shrink one file at a time, to the size in Settings.
  const canShrink = d.sizes && !Parental.locked(), nShrink = d.jobs.filter((j) => j.status.startsWith('shrink')).length;
  if (!canShrink) dlPanel = null;
  if (!dlPanel || !dlPanel.isConnected) {
    $('#dlShrink').replaceChildren(...(dlPanel ? [dlPanel] : canShrink && d.files.length ? [el('div', { className: 'row' },
      el('button', { type: 'button', textContent: 'make files smaller…', onclick: () => openShrink(d.sizes, shrinkScopes(d.files)) }))] : []));
  }
  $('#dlStopShrink').hidden = !d.sizes || Parental.locked() || nShrink < 2;
  $('#dlStopShrink').textContent = `stop shrinking (${nShrink})`;
  $('#dlFiles').replaceChildren(...(d.files.length ? d.files.map((f) => el('div', { className: 'item' },
    el('div', { className: 't' }, el('b', { textContent: f.rel.replace(/\.[^.]+$/, '') }), el('div', { className: 'muted', textContent: `${fmtSize(f.size)} · ${stamp(f.mtime)}` })),
    f.playable ? el('button', { type: 'button', className: 'solid', textContent: '▶ play', onclick: () => {
      stageChan = null;
      openStage(f.name.replace(/\.[^.]+$/, ''), [el('a', { className: 'btn', href: url(f, true), textContent: 'download' })], url(f));
    } }) : null,
    el('a', { className: 'btn', href: url(f, true), textContent: 'save' }),
    shrinking.has(f.rel) ? null : canShrink ? el('button', { type: 'button', textContent: 'shrink', title: 'Make this file smaller', onclick: () => openShrink(d.sizes, [{ label: f.name, body: { f: f.rel } }]) })
    : f.shrinkable && !d.sizes ? dlButton('shrink', async () => {
      if (confirm(`Shrink ${f.name} (${fmtSize(f.size)})?\n\nThe original is replaced by a smaller MP4. This cannot be undone.`)) await post('/api/downloads/shrink', { f: f.rel });
    }) : null,
    f.movie && !Parental.locked() ? el('button', { type: 'button', textContent: 'replace', title: 'Bad quality? Download this or another copy instead', onclick: () => replaceFile(f) }) : null,
    dlButton('delete', async () => { if (confirm('Delete ' + f.name + '?')) await api('/api/downloads/file?f=' + encodeURIComponent(f.rel), { method: 'DELETE' }); })))
    : [el('div', { className: 'muted', textContent: 'Nothing saved yet.' })]));
}
$('#dlStopShrink').onclick = async () => {
  if (!confirm('Stop shrinking? Files not finished yet keep their original size.')) return;
  try { const r = await post('/api/downloads/shrink/stop'); toast(`Stopped. ${r.stopped} ${r.stopped === 1 ? 'file keeps' : 'files keep'} the original size.`); } catch (e) { toast(e.message, true); }
  dlSig = ''; loadDownloads();
};
$('#dlClear').onclick = async () => { await api('/api/downloads/clear', { method: 'POST' }); loadDownloads(); };

/* ---------- watch in the browser ---------- */
// Where you left off is saved on the PC (shared by every device) for movies ("m-<id>") and episodes ("e-<id>").
let prog = null;   // { key, ended, lastSave, extra }
const hms = (t) => { t = Math.floor(t); const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = t % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0'); };
function persistProgress() {
  const p = prog;
  if (!p || !(video.currentTime > 5 || p.ended)) return;
  const dur = Number.isFinite(video.duration) ? video.duration : 0;
  const body = { pos: Math.floor(video.currentTime), dur: Math.floor(dur), ...(p.extra || {}) };
  if (p.ended) body.watched = true;
  p.lastSave = Date.now();
  api('/api/progress/' + p.key, { method: 'PUT', body }).catch(() => {});
}
window.saveProgress = () => { persistProgress(); prog = null; };   // called by stopVideo()

// Hook the player up to progress saving; resume where this was left (only where the file is seekable).
// extra: saved with the position (an episode's show and "S1E2" label, for continue watching on the tv shows home).
function trackProgress(key, seekable, onEnded, extra) {
  prog = { key, ended: false, lastSave: Date.now(), extra };
  const mine = prog;
  video.ontimeupdate = () => { if (prog === mine && Date.now() - mine.lastSave > 15000) persistProgress(); };
  video.onpause = () => { if (prog === mine && !video.ended) persistProgress(); };
  video.onended = () => { if (prog !== mine) return; mine.ended = true; persistProgress(); if (onEnded) onEnded(); };
  if (!seekable) return;
  api('/api/progress?keys=' + key).then((r) => {
    const p = r[key];
    if (prog !== mine || !p || p.watched || p.pos < 15 || (p.dur && p.pos > p.dur * 0.95)) return;   // nearly finished: start over
    const seek = () => { if (prog === mine && video.currentTime < 5) { video.currentTime = p.pos; toast('Resuming at ' + hms(p.pos)); } };
    if (video.readyState >= 1) seek(); else video.onloadedmetadata = seek;
  }).catch(() => {});
}

// Plain mp4/webm is streamed straight from the provider (seekable). Anything else, or anything the browser
// rejects, is converted to H.264/AAC HLS by ffmpeg on the PC. "no sound?" switches to the converted stream manually.
// opts.local: a downloaded copy (played from the PC, no provider connection); opts.onEnded: what to do afterwards;
// opts.series / opts.label: the episode's show (parental controls check it) and "S1E2" for continue watching.
function playVod(key, ext, title, extraActions = [], opts = {}) {
  const qs = [ext ? 'ext=' + encodeURIComponent(ext) : '', opts.series ? 's=' + encodeURIComponent(opts.series) : ''].filter(Boolean).join('&');
  const q = qs ? '?' + qs : '';
  const extra = opts.series ? { show: String(opts.series), label: opts.label || '' } : undefined;
  const direct = opts.local || `/vodplay/${key}/direct${q}`, hlsUrl = `/vodplay/${key}/index.m3u8${q}`;
  stageChan = null;
  let converted = false;
  const convert = (why) => {
    if (converted) return;
    converted = true;
    attach(hlsUrl);
    trackProgress(key, false, opts.onEnded, extra);
    $('#stStatus').textContent = why;
    video.onerror = () => { $('#stStatus').textContent = 'This video could not be played or converted.'; };
  };
  const convBtn = el('button', { type: 'button', textContent: "no sound / won't play?", title: 'Convert for the browser', onclick: () => convert('Converting for your browser… the first picture takes up to 30 seconds.') });
  const restart = el('button', { type: 'button', textContent: '⟲ start over', onclick: () => { video.currentTime = 0; video.play().catch(() => {}); } });
  const direct_ok = !!opts.local || /^(mp4|m4v|webm)$/i.test(ext || '');
  openStage(title, [...extraActions, restart, convBtn], direct_ok ? direct : hlsUrl);
  trackProgress(key, direct_ok, opts.onEnded, extra);
  if (direct_ok) video.onerror = () => convert('This file needs converting for the browser… the first picture takes up to 30 seconds.');
  else { converted = true; $('#stStatus').textContent = 'Converting for your browser… the first picture takes up to 30 seconds.'; }
}

// flat: every episode in order (with .season, and .file when a playable downloaded copy exists).
let nextTimer = null;
function playEpisode(show, flat, e) {
  clearInterval(nextTimer);
  const i = flat.findIndex((x) => x.id === e.id);
  const ep = flat[i] || e, next = flat[i + 1];
  const label = `${show.name} S${ep.season}E${ep.num}${ep.title ? ' · ' + ep.title : ''}`;
  const onEnded = next ? () => {
    let n = 8;
    const tick = () => {
      if ($('#stage').hidden || !video.ended) return clearInterval(nextTimer);
      if (n <= 0) { clearInterval(nextTimer); return playEpisode(show, flat, next); }
      $('#stStatus').replaceChildren(`Next: S${next.season}E${next.num}${next.title ? ' · ' + next.title : ''} in ${n--} s `,
        el('button', { type: 'button', textContent: 'cancel', onclick: () => { clearInterval(nextTimer); $('#stStatus').textContent = ''; } }));
    };
    tick(); nextTimer = setInterval(tick, 1000);
  } : null;
  playVod('e-' + ep.id, ep.ext, label,
    next ? [el('button', { type: 'button', textContent: '▶ next episode', onclick: () => playEpisode(show, flat, next) })] : [],
    { local: ep.file && !Parental.locked() ? `/dl?f=${encodeURIComponent(ep.file)}` : null, onEnded, series: show.id, label: `S${ep.season}E${ep.num}` });
}
