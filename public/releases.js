'use strict';
/* PrimeTV movies view: home / browse all / discover / my movies, the counterpart of the tv shows page (shows.js).
   Discover cards, movies the provider does not have yet, and monitored movies (downloaded as soon as they appear).
   Loaded after app.js and vod.js and shares their helpers ($, el, api, view, setView, openStage, openLib...). */

let mvSearch = '', mvPoll = null, mineTok = 0;
const DAYMS = 86400000;
const fmtDay = (ms) => {
  const d = new Date(ms), sameYear = d.getUTCFullYear() === new Date().getFullYear();
  // TMDB dates are calendar days (UTC midnight); format in UTC so they don't shift a day.
  return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: sameYear ? undefined : 'numeric', timeZone: 'UTC' });
};
const daysAway = (ms) => {
  const today = Date.UTC(new Date().getFullYear(), new Date().getMonth(), new Date().getDate());
  const days = Math.round((ms - today) / DAYMS);
  if (days === 0) return 'today';
  if (days === 1) return 'tomorrow';
  if (days > 1) return days < 60 ? `in ${days} days` : `in ${Math.round(days / 30)} months`;
  return 'out now';
};
const WSTAT = { waiting: '◆ monitoring: not on your provider yet', queued: '⏳ found, queued', downloading: '⬇ downloading…', done: '✓ downloaded', failed: '⚠ download failed' };

async function toggleWatch(m, btn) {
  btn.disabled = true;
  try {
    if (m.watch) {
      if (!confirm(`Stop monitoring “${m.title}”?${m.watch === 'done' ? ' The downloaded file is kept.' : ''}`)) return;
      await api('/api/watchlist/' + m.id, { method: 'DELETE' });
      m.watch = null; m.kids = null;
    } else {
      const w = await api('/api/watchlist', { method: 'POST', body: { tmdbId: m.id, kids: m.kidPick } });
      m.watch = w.status; m.kids = w.kids;
      if (w.kids) toast(`${m.title} will be saved in Kids Movies`);
      // Give the immediate provider check a moment, then show its result.
      setTimeout(async () => { const l = await api('/api/watchlist').catch(() => null); const x = l && l.items.find((i) => i.tmdbId === m.id); if (x) { m.watch = x.status; paint(m); } countWatch(l); }, 2500);
    }
    paint(m); countWatch();
    if (mineShown() && !mvSearch) loadWatchlist();
  } catch (e) { toast(e.message, true); }
  finally { btn.disabled = false; }
}
function paintBtn(m, btn) {
  btn.classList.toggle('on', !!m.watch);
  btn.textContent = m.watch ? WSTAT[m.watch] : m.onProvider ? '⬇ download' : '＋ monitor';
  btn.title = m.watch ? 'Stop monitoring' : m.onProvider ? '' : 'Download it as soon as your provider has it';
}
const paint = (m) => (m.buttons || []).forEach((b) => paintBtn(m, b));
function watchButton(m) {
  const btn = el('button', { type: 'button', className: 'mon' });
  btn.onclick = () => toggleWatch(m, btn);
  (m.buttons ||= new Set()).add(btn);
  return btn;
}

// The info panel of a movie from TMDB's lists (it may not be on the provider yet).
async function openRelease(m) {
  const kids = Parental.locked();   // monitoring and downloads need the PIN
  m.buttons = new Set();
  const btn = watchButton(m);
  const dates = () => [m.theatrical ? `Theaters ${fmtDay(m.theatrical)}` : '',
    m.digital ? `Streaming ${fmtDay(m.digital)}` : m.digitalEstimate ? `Streaming est. ~${fmtDay(m.digitalEstimate)}` : 'Streaming not announced'].filter(Boolean).join(' · ');
  const current = showSheet(`${m.title}${m.year ? ` (${m.year})` : ''}`, { poster: m.poster, meta: [dates()], plot: m.overview || 'loading movie info…', actions: kids ? [] : [btn] });
  paintBtn(m, btn);
  if (!kids) $('#shBody').append(el('p', { className: 'muted', textContent: 'A monitored movie is downloaded as soon as your provider has it (CAM and TS copies are skipped). Find it under My movies.' }));
  const kid = { kids: m.watch ? !!m.kids : m.kidPick };
  let x;
  try { x = await api('/api/movies/info/' + m.id); }
  catch (e) { if (current() && !m.overview) $('#shPlot').textContent = 'Movie info is unavailable: ' + e.message; return; }
  if (!current()) return;
  Object.assign(m, { theatrical: x.theatrical, digital: x.digital, digitalEstimate: x.digitalEstimate, onProvider: x.onProvider, watch: x.watch, kids: x.kids });
  if (x.audience && !Parental.locked()) {
    kid.aud = x.audience;
    if (m.watch) kid.kids = !!m.kids;
    $('#shKids').replaceChildren(kidsChooser('movies', kid, async (on) => {
      if (m.watch) { m.kids = (await api(`/api/watchlist/${m.id}/kids`, { method: 'PUT', body: { on } })).kids; if (mineShown() && !mvSearch) loadWatchlist(); }
      m.kidPick = on;
    }));
  }
  if (x.poster) sheetPoster(x.poster);
  $('#shTagline').textContent = x.tagline;
  $('#shMeta').textContent = [x.certification, runtime(x.runtime), x.rating ? '★ ' + x.rating.toFixed(1) : ''].filter(Boolean).join(' · ');
  $('#shPlot').textContent = x.overview || 'No description available.';
  sheetFacts([['Genre', x.genres], ['Director', x.director], ['Cast', x.cast],
    ['Theaters', x.theatrical ? `${fmtDay(x.theatrical)} · ${daysAway(x.theatrical)}` : ''],
    ['Streaming', x.digital ? `${fmtDay(x.digital)} · ${daysAway(x.digital)}` : x.digitalEstimate ? `not announced · est. ~${fmtDay(x.digitalEstimate)}` : 'not announced'],
    ['On your provider', x.onProvider || 'not yet'], ['Trailer', trailerLink(x.trailer)]]);
  if (x.provider) $('#shActions').prepend(el('button', { type: 'button', className: 'solid', textContent: '▶ watch now',
    onclick: () => { sheetClose(); playVod('m-' + x.provider.id, x.provider.ext, x.title); } }));
  paint(m);
}

/* ---------- discover: cards like the tv shows ones ---------- */
// m: an entry of /api/vod/discover?kind=movies, or a TMDB search result shaped by fromSearch().
function releaseLine(m) {
  const now = Date.now();
  if (m.theatrical && m.theatrical > now) return `in theaters ${fmtDay(m.theatrical)}`;
  if (m.digital) return m.digital > now ? `streaming ${fmtDay(m.digital)}` : `streaming since ${fmtDay(m.digital)}`;
  if (!m.provider && m.digitalEstimate > now) return `streaming est. ${fmtDay(m.digitalEstimate)}`;
  return '';
}
function discoverMovieCard(m) {
  const po = posterBox(m.name, m.poster);
  if (m.trending) po.append(el('b', { className: 'rank', textContent: '#' + m.trending }));
  const tags = [];
  if (m.watch) tags.push([m.watch === 'done' ? '✓ downloaded' : '◆ monitoring', 'new']);
  if (m.trending) tags.push(['🔥 trending', 'hot']);
  if (m.theaters) tags.push(['● in theaters', 'live']);
  if (!m.provider) tags.push(['not on your provider yet', '']);
  const sub = [m.year || '', m.rating ? '★ ' + m.rating.toFixed(1) : '', m.cert, m.audience?.kids ? 'kids' : ''].filter(Boolean).join(' · ');
  const line = releaseLine(m);
  return el('button', { type: 'button', className: 'card', title: m.provider ? `${m.name} · on your provider as “${m.provider.name}”` : `${m.name} · not on your provider yet`, onclick: () => openDiscoveredMovie(m) }, po,
    el('div', { className: 'ct' }, el('b', { textContent: m.name }), sub ? el('span', { textContent: sub }) : null,
      line ? el('span', { className: 'ep', textContent: line }) : null,
      tags.length ? el('div', { className: 'tags' }, ...tags.map(([t, c]) => el('span', { className: 'tag ' + c, textContent: t }))) : null));
}
function openDiscoveredMovie(m) {
  if (!m.provider || !m.provider.id) {
    return openRelease({ id: m.tmdbId, title: m.name, year: m.year, poster: m.poster, overview: m.overview, theatrical: m.theatrical, digital: m.digital,
      digitalEstimate: m.digitalEstimate, onProvider: m.provider ? m.provider.name : null, watch: m.watch, kids: m.kids });
  }
  return openSheet('movies', { id: m.provider.id, ext: m.provider.ext, name: m.name, logo: m.poster || m.provider.logo, year: m.year, rating: m.rating, facts: [
    ['Popularity', `${m.popularity}${m.trending ? ` · #${m.trending} trending this week` : ''}${m.popularRank ? ` · #${m.popularRank} most popular` : ''}`],
    ['Theaters', m.theatrical ? `${fmtDay(m.theatrical)} · ${daysAway(m.theatrical)}` : ''],
    ['Streaming', m.digital ? `${fmtDay(m.digital)} · ${daysAway(m.digital)}` : ''],
  ] });
}
const fromSearch = (m) => ({ ...m, tmdbId: m.id, name: m.title, cert: m.certification, provider: m.onProvider ? { name: m.onProvider } : null });

/* ---------- my movies: monitored movies, and finding any movie to monitor ---------- */
async function loadMyMovies() {
  clearTimeout(mvPoll);
  if (!mvSearch) return loadWatchlist();
  const tok = ++mineTok;
  $('#mvMsg').textContent = 'searching…';
  try {
    const r = await api('/api/movies/search?q=' + encodeURIComponent(mvSearch));
    if (tok !== mineTok) return;
    $('#mvMsg').textContent = r.needsKey ? 'Finding movies to monitor needs a TMDB key (Settings → movies & tv shows).' : `${r.items.length} ${r.items.length === 1 ? 'movie' : 'movies'} named “${mvSearch}”`;
    $('#movies').replaceChildren(el('div', { className: 'grid' }, ...r.items.map((m) => discoverMovieCard(fromSearch(m)))));
  } catch (e) { if (tok === mineTok) { $('#mvMsg').textContent = ''; $('#movies').replaceChildren(el('p', { className: 'err', textContent: e.message })); } }
}

async function countWatch(l) {
  try { l = l || await api('/api/watchlist'); const n = l.items.filter((i) => i.status !== 'done').length; $('#wCount').textContent = l.items.length ? `(${n || l.items.length})` : ''; } catch { /* ignore */ }
}

async function loadWatchlist() {
  clearTimeout(mvPoll);
  const tok = ++mineTok;
  let r;
  try { r = await api('/api/watchlist'); } catch (e) { if (tok === mineTok) $('#movies').replaceChildren(el('div', { className: 'err', textContent: e.message })); return; }
  if (tok !== mineTok) return;
  const st = r.status;
  $('#wInfo').textContent = !r.items.length ? 'Find a movie below and tap “＋ monitor” to have it downloaded as soon as your provider has it.'
    : st.checking ? 'checking your provider…'
      : [st.lastCheck ? 'checked ' + ago(st.lastCheck) : 'not checked yet', st.nextCheck > Date.now() ? 'next check in ' + until(st.nextCheck) : 'next check within a few minutes', 'saves to ' + st.movieDir + (r.items.some((i) => i.kids) ? ` · kids to ${st.kidsDir}` : '')].join(' · ')
        + (st.lastError ? ' · problem: ' + st.lastError : '');
  $('#wCheck').disabled = !!st.checking || !r.items.length;
  $('#mvMsg').textContent = '';
  countWatch(r);
  $('#movies').replaceChildren(...(r.items.length ? r.items.map(monitoredMovie)
    : [el('div', { className: 'empty' }, el('div', { className: 'big', textContent: 'no monitored movies yet' }),
      el('p', { textContent: 'Discover lists what is in theaters and coming soon. Monitor a movie there and PrimeTV downloads it as soon as your provider has it.' }))]));
  if (st.checking || r.items.some((i) => i.status === 'downloading' || i.status === 'queued')) mvPoll = setTimeout(() => mineShown() && !mvSearch && loadWatchlist(), 3000);
}

function monitoredMovie(w) {
  let line = WSTAT[w.status].replace(/^\S+ /, '');
  if (w.status === 'downloading') line += w.total ? ` ${Math.floor(w.bytes / w.total * 100)}% · ${fmtSize(w.bytes)} of ${fmtSize(w.total)}` : ` ${fmtSize(w.bytes)}`;
  if (w.status === 'done') line += ` · ${fmtSize(w.bytes)}`;
  const when = w.status === 'done' ? '' : releaseLine(w);
  const bar = w.status === 'downloading' && w.total ? el('div', { className: 'bar-t' }, el('i')) : null;
  if (bar) bar.firstChild.style.setProperty('--p', (w.bytes / w.total * 100).toFixed(1) + '%');
  const btn = (textContent, onclick, className = '') => el('button', { type: 'button', textContent, className, onclick });
  const act = (fn) => async () => { try { await fn(); } catch (e) { toast(e.message, true); } loadWatchlist(); };
  return el('div', { className: 'item show-row' },
    w.poster ? el('img', { src: w.poster, alt: '', loading: 'lazy', referrerPolicy: 'no-referrer', onerror() { this.remove(); } }) : null,
    el('div', { className: 't' }, el('b', { textContent: w.title + (w.year ? ` (${w.year})` : '') }),
      el('div', { className: 'muted', textContent: [w.kids ? 'kids' : '', line, when].filter(Boolean).join(' · ') }),
      w.status === 'failed' && w.error ? el('div', { className: 'err', textContent: w.error }) : null, bar),
    w.playable ? btn('▶ play', () => {
      stageChan = null;
      openStage(w.title, [el('a', { className: 'btn', href: media(`/dl/movie/${w.tmdbId}?download=1`), textContent: 'download' })], `/dl/movie/${w.tmdbId}`);
    }, 'solid') : null,
    w.status === 'done' && !w.playable ? el('a', { className: 'btn', href: media(`/dl/movie/${w.tmdbId}?download=1`), textContent: 'save' }) : null,
    btn('open', () => openRelease({ ...w, id: w.tmdbId, watch: w.status, onProvider: w.providerName }), w.playable ? '' : 'solid'),
    w.status === 'failed' ? btn('retry', act(() => api(`/api/watchlist/${w.tmdbId}/retry`, { method: 'POST' }))) : null,
    btn('remove', act(async () => {
      const del = w.status === 'done' && confirm(`Also delete the downloaded file?\n\n${w.file}\n\nOK = delete file, Cancel = keep file`);
      if (w.status !== 'done' && !confirm(`Stop monitoring “${w.title}”?`)) return;
      await api(`/api/watchlist/${w.tmdbId}${del ? '?deleteFile=1' : ''}`, { method: 'DELETE' });
    })));
}

let mvqt; $('#mvq').oninput = () => { clearTimeout(mvqt); mvqt = setTimeout(() => { mvSearch = $('#mvq').value.trim(); loadMyMovies(); }, 400); };
$('#wCheck').onclick = async () => {
  $('#wCheck').disabled = true; $('#wInfo').textContent = 'checking your provider…';
  try { await api('/api/watchlist/check', { method: 'POST' }); } catch (e) { toast(e.message, true); }
  if (mineShown() && !mvSearch) loadWatchlist();
};

/* ---------- the movies page: home / browse all / discover / my movies ---------- */
let mvTab = prefs.get('movies.tab2', 'home');
// Tabs of versions before 2.10.0: the release lists are filters of Discover now, the watchlist is My movies.
if (['upcoming', 'theaters', 'streaming'].includes(mvTab)) mvTab = 'discover';
if (mvTab === 'watchlist') mvTab = 'mine';
const mineShown = () => view === 'movies' && mvTab === 'mine';
function openMovies() {
  if (!document.querySelector(`#mvLists button[data-list="${mvTab}"]`)) mvTab = 'home';
  document.querySelectorAll('#mvLists button').forEach((b) => b.classList.toggle('on', b.dataset.list === mvTab));
  $('#mvHome').hidden = mvTab !== 'home';
  $('#mvLibrary').hidden = mvTab !== 'library';
  $('#mvDiscover').hidden = mvTab !== 'discover';
  $('#mvMine').hidden = mvTab !== 'mine';
  $('#mvLists button.on')?.scrollIntoView({ block: 'nearest', inline: 'center' });
  clearTimeout(mvPoll);
  if (mvTab === 'home') loadHome('movies');
  else if (mvTab === 'library') openLib('movies'); else if (mvTab === 'discover') loadDiscover('movies'); else loadMyMovies();
  if (mvTab !== 'mine') countWatch();
}
$('#mvLists').onclick = (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  mvTab = b.dataset.list;
  prefs.set('movies.tab2', mvTab);
  openMovies();
};
