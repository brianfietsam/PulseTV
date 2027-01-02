'use strict';
/* PrimeTV TV shows: monitored shows (Sonarr-style), the show sheet with seasons/episodes, watch progress.
   Loaded after app.js and vod.js and shares their helpers ($, el, api, toast, showSheet, queue, playEpisode...). */

const TV = { tab: 'home', loaded: false, timer: 0, opts: null };
// Short explanations shown under the Monitor choice, after Sonarr's.
const MONITOR_HELP = {
  all: 'Every episode, including new ones the provider adds later.',
  future: 'Only episodes the provider adds from now on.',
  missing: 'Every episode you don’t have yet, plus new ones.',
  existing: 'Episodes on the provider now; nothing new.',
  recent: 'Episodes from the last 90 days, plus new ones.',
  pilot: 'Only the first episode.',
  first: 'Only the first season.',
  latest: 'Only the newest season.',
  none: 'Nothing is downloaded automatically; turn on seasons or episodes yourself.',
};
const STATUS_TEXT = { downloaded: '✓ downloaded', downloading: 'downloading', queued: 'queued', failed: 'failed', missing: 'missing', unmonitored: '' };
const ago = (ms) => { const m = Math.round((Date.now() - ms) / 60000); return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : m < 1440 ? Math.round(m / 60) + ' h ago' : Math.round(m / 1440) + ' days ago'; };
const until = (ms) => { const m = Math.max(0, Math.round((ms - Date.now()) / 60000)); return m < 60 ? m + ' min' : Math.floor(m / 60) + ' h ' + (m % 60) + ' min'; };
const sxe = (e) => `S${e.season}E${e.num}`;

/* ---------- the tv shows page: home / browse all / discover / my shows ---------- */
function openShows() {
  document.querySelectorAll('#tvLists button').forEach((b) => b.classList.toggle('on', b.dataset.list === TV.tab));
  $('#tvHome').hidden = TV.tab !== 'home';
  $('#tvLibrary').hidden = TV.tab !== 'library';
  $('#tvDiscover').hidden = TV.tab !== 'discover';
  $('#tvMine').hidden = TV.tab !== 'mine';
  if (TV.tab === 'home') loadHome('series');
  else if (TV.tab === 'library') openLib('shows'); else if (TV.tab === 'discover') loadDiscover(); else loadMine();
  countShows();
}
$('#tvLists').onclick = (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  TV.tab = b.dataset.list;
  prefs.set('tvTab2', TV.tab);
  openShows();
};
TV.tab = ['library', 'mine', 'discover'].includes(prefs.get('tvTab2', 'home')) ? prefs.get('tvTab2') : 'home';

/* ---------- discover: what is hot right now, among the shows your provider has ---------- */
const DC_LABEL = { all: 'Trending, popular, airing and new shows', trending: 'Trending on TMDB this week', airing: 'Airing now: episodes this week',
  recent: 'New episodes in the last 30 days', new: 'Series that premiered in the last 6 months', popular: 'Most popular shows right now' };
const shortDay = (ms) => new Date(ms).toLocaleDateString([], { month: 'short', day: 'numeric', timeZone: 'UTC' });
function epWhen(ms) {
  const today = Date.UTC(new Date().getFullYear(), new Date().getMonth(), new Date().getDate());
  const d = Math.round((ms - today) / 86400000);
  if (d === 0) return 'today';
  if (d === 1) return 'tomorrow';
  if (d === -1) return 'yesterday';
  if (d > 1 && d < 7) return new Date(ms).toLocaleDateString([], { weekday: 'short', timeZone: 'UTC' });
  if (d < 0 && d > -30) return -d + ' days ago';
  return shortDay(ms);
}
// 'YYYY-MM-DD' as "Jan 5, 2021"; '' when it is not a date.
function airDay(d) {
  const t = /^\d{4}-\d\d-\d\d$/.test(d || '') ? Date.parse(d + 'T00:00:00Z') : NaN;
  return isNaN(t) ? '' : new Date(t).toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
}
const todayYmd = () => { const d = new Date(), p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; };
const airedText = (d) => { const s = airDay(d); return s && `${d > todayYmd() ? 'airs' : 'aired'} ${s}`; };
// "aired Jan 5, 2021 – Mar 9, 2021" for a season, from the episodes whose dates are known.
function seasonAired(eps) {
  const days = eps.map((e) => e.airDate).filter(airDay).sort();
  if (!days.length) return '';
  const a = days[0], b = days[days.length - 1];
  return airedText(a) + (a === b ? '' : ` – ${airDay(b)}`);
}
const epLine = (e) => (e ? `S${e.season}E${e.num} ${epWhen(e.date)}` : '');

// The Discover tab of both pages: what differs between tv shows and movies.
const DISC = {
  series: { ids: 'dc', pref: 'dc', word: 'shows', label: DC_LABEL, card: (s) => discoverCard(s), anywhere: [] },
  movies: { ids: 'md', pref: 'md', word: 'movies', card: (m) => discoverMovieCard(m), anywhere: ['theaters', 'streaming', 'soon'],   // also lists movies the provider lacks
    label: { all: 'Trending, popular and new movies', trending: 'Trending on TMDB this week', popular: 'Most popular movies right now', new: 'Released in the last 12 months',
      theaters: 'Now playing in theaters', streaming: 'Recent and upcoming streaming releases', soon: 'Major movies coming to theaters' } },
};
for (const k of ['series', 'movies']) Object.assign(DISC[k], { filter: prefs.get(DISC[k].pref + '.filter', 'all'), tok: 0 });

async function loadDiscover(kind = 'series') {
  const D = DISC[kind], tok = ++D.tok, $d = (x) => $('#' + D.ids + x);
  if (!D.label[D.filter]) D.filter = 'all';
  document.querySelectorAll(`#${D.ids}Filters button`).forEach((b) => b.classList.toggle('on', b.dataset.f === D.filter));
  $d('Sort').value = prefs.get(D.pref + '.sort', 'popularity');
  $d('Note').textContent = 'Checking what’s popular right now and matching it to your provider… (the first time takes a little while)';
  let r;
  try {
    r = await api(`/api/vod/discover?kind=${kind}&filter=${D.filter}&sort=${$d('Sort').value}${D.all ? '&unfiltered=1' : ''}`);
    if (kind === 'movies' && !r.needsKey && r.kind !== 'movies') throw new Error('Discover for movies needs the latest PrimeTV Server. It updates itself when nobody is watching.');
  } catch (e) { if (tok === D.tok) { $d('Note').textContent = ''; $d('Grid').replaceChildren(el('p', { className: 'err', textContent: e.message })); } return; }
  if (tok !== D.tok) return;
  if (r.needsKey) {
    $d('Note').textContent = '';
    $d('Grid').replaceChildren(el('div', { className: 'panel' }, el('b', { textContent: `Connect TMDB to discover ${D.word}` }),
      el('div', { className: 'muted', textContent: 'Discovery uses TMDB’s popularity and release dates. Create a free account at themoviedb.org, copy the API key and paste it under Settings → movies & tv shows.' }),
      el('button', { type: 'button', textContent: 'Open Settings', onclick: () => setView('settings') })));
    return;
  }
  document.querySelectorAll(`#${D.ids}Filters button`).forEach((b) => {
    const n = r.counts[b.dataset.f];
    b.textContent = b.textContent.replace(/ \(\d+\)$/, '') + (n != null ? ` (${n})` : '');
  });
  const have = r.items.filter((x) => x.provider).length;
  $d('Note').textContent = D.anywhere.includes(r.filter) ? `${D.label[r.filter]} · ${r.items.length} movies, ${have} on your provider`
    : `${D.label[r.filter]} · ${r.items.length} on your provider · from ${r.checked} ${D.word} TMDB lists right now`;
  // Release lists leave out smaller and foreign movies (Settings → movies & tv shows); this shows them for now.
  if (r.hidden || (D.all && D.anywhere.includes(r.filter))) {
    $d('Note').append(D.all ? ' · showing everything ' : ` · ${r.hidden} smaller or foreign hidden `,
      el('button', { type: 'button', className: 'relall', textContent: D.all ? 'hide smaller and foreign' : 'show all', onclick: () => { D.all = !D.all; loadDiscover(kind); } }));
  }
  $d('Grid').replaceChildren(...(r.items.length ? r.items.map(D.card)
    : [el('div', { className: 'empty' }, el('div', { className: 'big', textContent: 'nothing here right now' }),
      el('p', { textContent: `None of these ${D.word} are on your provider (or they are in categories you hid).` }))]));
}

const posterBox = (name, src) => el('div', { className: 'po' }, el('span', { textContent: name }),
  src ? el('img', { src, loading: 'lazy', alt: '', referrerPolicy: 'no-referrer', onerror() { this.remove(); } }) : null);

function discoverCard(s) {
  const po = posterBox(s.name, s.poster);
  if (s.trending) po.append(el('b', { className: 'rank', textContent: '#' + s.trending }));
  const tags = [];
  if (s.trending) tags.push(['🔥 trending', 'hot']);
  if (s.airing) tags.push(['● airing', 'live']);
  if (s.isNew) tags.push(['new series', 'new']);
  else if (s.recent && !s.airing) tags.push(['new episodes', '']);
  const sub = [s.year || '', s.rating ? '★ ' + s.rating.toFixed(1) : '', s.network].filter(Boolean).join(' · ');
  const ep = s.nextEp ? 'next ' + epLine(s.nextEp) : s.lastEp ? 'latest ' + epLine(s.lastEp) : '';
  return el('button', { type: 'button', className: 'card', title: `${s.name} · on your provider as “${s.provider.name}”`, onclick: () => openDiscovered(s) }, po,
    el('div', { className: 'ct' }, el('b', { textContent: s.name }), sub ? el('span', { textContent: sub }) : null,
      ep ? el('span', { className: 'ep', textContent: ep }) : null,
      tags.length ? el('div', { className: 'tags' }, ...tags.map(([t, c]) => el('span', { className: 'tag ' + c, textContent: t }))) : null));
}

function openDiscovered(s) {
  const status = s.status === 'Returning Series' ? 'returning' : s.status ? s.status.toLowerCase() : '';
  openShowSheet({ id: s.provider.id, name: s.name, logo: s.poster || s.provider.logo, year: s.year, overview: s.overview, facts: [
    ['Popularity', `${s.popularity}${s.trending ? ` · #${s.trending} trending this week` : ''}${s.popularRank ? ` · #${s.popularRank} most popular` : ''}`],
    ['Status', [status, s.seasons ? s.seasons + (s.seasons === 1 ? ' season' : ' seasons') : '', s.network].filter(Boolean).join(' · ')],
    ['Latest episode', s.lastEp ? `S${s.lastEp.season}E${s.lastEp.num}${s.lastEp.name ? ' · ' + s.lastEp.name : ''} · aired ${shortDay(s.lastEp.date)}` : ''],
    ['Next episode', s.nextEp ? `S${s.nextEp.season}E${s.nextEp.num}${s.nextEp.name ? ' · ' + s.nextEp.name : ''} · ${shortDay(s.nextEp.date)}` : ''],
    ['On your provider', `${s.provider.name} (${s.provider.cat})`],
  ] }, [s.year || '', s.rating ? '★ ' + s.rating.toFixed(1) : '', s.genres]);
}
for (const kind of ['series', 'movies']) {
  const D = DISC[kind];
  $(`#${D.ids}Filters`).onclick = (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    D.filter = b.dataset.f; prefs.set(D.pref + '.filter', D.filter);
    loadDiscover(kind);
  };
  $(`#${D.ids}Sort`).onchange = () => { prefs.set(D.pref + '.sort', $(`#${D.ids}Sort`).value); loadDiscover(kind); };
}

async function countShows() {
  try { const r = await api('/api/shows'); $('#tvCount').textContent = r.items.length ? `(${r.items.length})` : ''; TV.opts = r.options; } catch { /* signed out */ }
}

function tvStatusText(st) {
  if (st.checking) return 'checking your provider for new episodes…';
  const parts = [];
  parts.push(st.lastCheck ? 'checked ' + ago(st.lastCheck) : 'not checked yet');
  if (st.next) parts.push(st.next > Date.now() + 60000 ? 'next check in ' + until(st.next) : 'next check within a few minutes');
  parts.push(`every ${st.everyHours} h (Settings → tv shows)`);
  return parts.join(' · ') + (st.lastError ? ' · problem: ' + st.lastError : '');
}
const countsText = (c) => (c ? [`${c.downloaded} of ${c.total} downloaded`, c.active ? `${c.active} downloading` : '', c.missing ? `${c.missing} missing` : ''].filter(Boolean).join(' · ') : 'not checked yet');

async function loadMine() {
  clearTimeout(TV.timer);
  let r;
  try { r = await api('/api/shows'); } catch (e) { $('#tvList').replaceChildren(el('div', { className: 'err', textContent: e.message })); return; }
  TV.opts = r.options;
  $('#tvCount').textContent = r.items.length ? `(${r.items.length})` : '';
  $('#tvInfo').textContent = r.items.length ? tvStatusText(r.status) : 'Open a show and tap “＋ monitor” to have new episodes downloaded automatically.';
  $('#tvCheck').disabled = !!r.status.checking || !r.items.length;
  $('#tvList').replaceChildren(...(r.items.length ? r.items.sort((a, b) => a.name.localeCompare(b.name)).map((s) => el('div', { className: 'item show-row' },
    s.logo ? el('img', { src: s.logo, alt: '', loading: 'lazy', referrerPolicy: 'no-referrer', onerror() { this.remove(); } }) : null,
    el('div', { className: 't' }, el('b', { textContent: s.name + (s.year ? ` (${s.year})` : '') }),
      el('div', { className: 'muted', textContent: `${s.kids ? 'kids · ' : ''}monitoring: ${s.monitorLabel.toLowerCase()} · ${countsText(s.counts)}` }),
      s.lastError ? el('div', { className: 'err', textContent: s.lastError }) : null),
    el('button', { type: 'button', className: 'solid', textContent: 'open', onclick: () => openShowSheet({ id: s.id, name: s.name, logo: s.logo, year: s.year }) }),
    el('button', { type: 'button', textContent: 'search', title: 'Look for missing episodes now', onclick: () => checkShows(s.id) })))
    : [el('div', { className: 'empty' }, el('div', { className: 'big', textContent: 'no monitored shows yet' }),
      el('p', { textContent: 'Monitoring works like Sonarr: pick which episodes you want, and PrimeTV downloads them as soon as your provider has them.' }))]));
  const busy = r.status.checking || r.items.some((s) => s.counts && s.counts.active);
  if (view === 'shows' && TV.tab === 'mine') TV.timer = setTimeout(loadMine, busy ? 3000 : 30000);
}
async function checkShows(id) {
  toast(id ? 'Searching for missing episodes…' : 'Checking your provider for new episodes…');
  const p = api('/api/shows/check', { method: 'POST', body: id ? { id } : {} });
  if (TV.tab === 'mine' && view === 'shows') setTimeout(loadMine, 300);
  try { const r = await p; toast(r.queued ? `${r.queued} ${r.queued === 1 ? 'episode' : 'episodes'} queued for download` : 'Nothing new to download'); }
  catch (e) { toast(e.message, true); }
  if (TV.tab === 'mine' && view === 'shows') loadMine();
}
$('#tvCheck').onclick = () => checkShows();

/* ---------- a show: seasons, episodes, monitoring, progress ---------- */
let showTimer = 0;
async function openShowSheet(it, meta = [it.year || '', it.rating ? '★ ' + it.rating.toFixed(1) : '']) {
  clearTimeout(showTimer);
  const current = showSheet(it.name, { poster: it.logo, meta });
  $('#shBody').append(el('div', { className: 'muted', textContent: 'loading seasons…' }));
  const ui = { panel: false, kid: {}, mon: null, size: '', shrink: null };
  let s;
  try { s = await api('/api/vod/series/' + encodeURIComponent(it.id)); }
  catch (e) { if (current()) $('#shBody').replaceChildren(el('div', { className: 'err', textContent: e.message })); return; }
  if (!current()) return;
  const flat = s.seasons.flatMap((se) => se.episodes.map((e) => ({ ...e, season: se.season })));
  $('#shPlot').textContent = s.plot || it.overview || '';
  sheetFacts([...(it.facts || []), ['Genre', s.genres], ['Director', s.director], ['Cast', s.cast]]);
  $('#shMeta').textContent = [...meta, `${s.seasons.length} seasons`, `${flat.length} episodes`].filter(Boolean).join(' · ');

  const refresh = async () => {
    clearTimeout(showTimer);
    let st, pr;
    try {
      [st, pr] = await Promise.all([api('/api/shows/' + encodeURIComponent(it.id)),
        flat.length ? api('/api/progress?keys=' + flat.map((e) => 'e-' + e.id).join(',')) : {}]);
    } catch (e) { if (current()) $('#shBody').replaceChildren(el('div', { className: 'err', textContent: e.message })); return; }
    if (!current()) return;
    TV.opts = st.options;
    ui.mon = st.show;
    if (st.show) { ui.kid.kids = !!st.show.kids; ui.size = st.show.size || ''; }
    renderSize(it, s, st, ui, refresh);
    $('#shKids .kidpick')?.paint();
    flat.forEach((e) => { const x = st.episodes[e.id]; e.file = x && x.playable ? x.file : null; });
    renderShow(it, s, flat, st, pr, ui, refresh);
    const eps = Object.values(st.episodes), loading = eps.some((x) => x.status === 'queued' || x.status === 'downloading');
    const again = () => { if (!current()) return; if (ui.panel) showTimer = setTimeout(again, 3000); else refresh(); };   // not while choices are being made in the panel
    if (loading || eps.some((x) => x.shrinking !== undefined)) showTimer = setTimeout(again, loading ? 3000 : 10000);
  };
  await refresh();
  // Whether it is saved with the kids shows: for a monitored show a change applies at once, to episodes from now on.
  if (current()) askKids('series', it.id, ui.kid, async (on) => {
    if (!ui.mon) return;
    await api(`/api/shows/${encodeURIComponent(it.id)}/kids`, { method: 'PUT', body: { on } });
    toast(`New episodes will be saved in ${on ? 'Kids TV Shows' : 'TV Shows'}. Episodes you have stay where they are.`);
  });
  if (!current() || !flat.some((e) => e.season > 0 && !airDay(e.airDate))) return;
  let dates;   // extra detail only: the list stays as it is when TMDB (or an older server) has no answer
  try { dates = await api(`/api/vod/series/${encodeURIComponent(it.id)}/airdates`); } catch { return; }
  if (!current() || !Object.keys(dates).length) return;
  flat.forEach((e) => { if (dates[e.id]) e.airDate = dates[e.id]; });
  await refresh();
}

// "file size": for episodes of this show from now on, and a way to shrink the ones already here.
function renderSize(it, s, st, ui, refresh) {
  const box = $('#shSize');
  if (!st.sizes || Parental.locked()) return box.replaceChildren();   // a server from before 2.13.0
  const old = box.querySelector('select[aria-label="File size of new downloads"]');
  const sel = el('select', { 'aria-label': 'File size of new downloads' }, ...[['', sizeDefault(st.sizes)], ['original', 'Original size'], ...Object.entries(st.sizes.levels)]
    .map(([value, textContent]) => el('option', { value, textContent, selected: value === ui.size })));
  sel.onchange = async () => {
    const before = ui.size;
    ui.size = sel.value;
    if (!ui.mon) return;
    try { await api(`/api/shows/${encodeURIComponent(it.id)}/size`, { method: 'PUT', body: { size: ui.size } }); toast('Saved for new episodes. Episodes you have stay as they are.'); }
    catch (e) { ui.size = sel.value = before; toast(e.message, true); }
  };
  const have = Object.values(st.episodes).filter((x) => x.status === 'downloaded'), bytes = have.reduce((n, x) => n + (x.size || 0), 0);
  const open = () => {
    const mine = s.seasons.filter((se) => se.episodes.some((e) => (st.episodes[e.id] || {}).status === 'downloaded'));
    const scopes = [{ label: `All downloaded episodes of ${it.name}`, body: { show: it.id } },
      ...(mine.length > 1 ? mine.map((se) => ({ label: se.season === 0 ? 'Specials' : `Season ${se.season}`, body: { show: it.id, season: se.season } })) : [])];
    ui.shrink = shrinkPanel(st.sizes, scopes, () => { ui.shrink = null; refresh(); });
    box.append(ui.shrink); btn.hidden = true;
  };
  const btn = have.length ? el('button', { type: 'button', textContent: `make downloaded episodes smaller… (${fmtSize(bytes)})`, hidden: !!ui.shrink, onclick: open }) : null;
  const pick = el('div', { className: 'kidpick sizepick', role: 'group', 'aria-label': 'File size' }, el('span', { textContent: 'file size' }), sel, btn);
  // Refreshing must not close the list or the form while they are in use.
  if (old && (document.activeElement === old || ui.shrink)) { if (document.activeElement !== old) old.closest('.sizepick').replaceWith(pick); return; }
  box.replaceChildren(pick, ...(ui.shrink ? [ui.shrink] : []));
}

// The episode to offer first: the one you are part way through, else the one after the last you watched.
function upNext(flat, pr) {
  const P = (e) => pr['e-' + e.id];
  const partial = flat.filter((e) => P(e) && !P(e).watched && P(e).pos >= 15).sort((a, b) => P(b).at - P(a).at)[0];
  if (partial) return { e: partial, label: `▶ resume ${sxe(partial)}` };
  const watched = flat.filter((e) => P(e) && P(e).watched).sort((a, b) => P(b).at - P(a).at)[0];
  const regular = flat.filter((e) => e.season > 0);
  if (watched) {
    const next = flat[flat.findIndex((e) => e.id === watched.id) + 1];
    if (next) return { e: next, label: `▶ next: ${sxe(next)}` };
    return { e: regular[0] || flat[0], label: '▶ watch again from the start' };
  }
  return flat.length ? { e: regular[0] || flat[0], label: `▶ play ${sxe(regular[0] || flat[0])}` } : null;
}

function renderShow(it, s, flat, st, pr, ui, refresh) {
  const mon = st.show;
  const watch = (e) => { sheetClose(); playEpisode(it, flat, e); };
  const kids = typeof Parental !== 'undefined' && Parental.locked();   // downloads and monitoring need the PIN
  const nx = upNext(flat, pr);
  const save = () => ({ seriesId: it.id, kids: ui.kid.kids, size: ui.size });
  $('#shActions').replaceChildren(
    nx ? el('button', { type: 'button', className: 'solid', textContent: nx.label, onclick: () => watch(nx.e) }) : null,
    kids ? null : el('button', { type: 'button', className: mon ? 'mon on' : '', textContent: mon ? `◆ monitoring: ${mon.monitorLabel.toLowerCase()}` : '＋ monitor',
      'aria-expanded': ui.panel, onclick: () => { ui.panel = !ui.panel; renderShow(it, s, flat, st, pr, ui, refresh); } }),
    kids ? null : el('button', { type: 'button', textContent: `⬇ download all (${flat.length})`, onclick: () => { queue({ type: 'series', ...save() }, it.name); setTimeout(refresh, 600); } }));

  const body = [];
  if (ui.panel) body.push(monitorPanel(it, mon, ui, refresh));
  if (mon) {
    body.push(el('div', { className: 'mon-sum' },
      el('span', { className: 'muted', textContent: countsText(mon.counts) + (mon.lastSearch ? ' · searched ' + ago(mon.lastSearch) : '') }),
      el('button', { type: 'button', textContent: 'search for missing', onclick: async () => { await checkShows(it.id); refresh(); } })));
  }
  const E = st.episodes;
  for (const se of [...s.seasons].sort((a, b) => b.season - a.season)) {   // newest season first, specials last
    const eps = se.episodes.map((e) => flat.find((x) => x.id === e.id));
    const have = eps.filter((e) => E[e.id] && E[e.id].status === 'downloaded').length;
    const monCount = eps.filter((e) => E[e.id] && E[e.id].monitored).length;
    const seasonOn = mon ? monCount > 0 : false;
    const label = se.season === 0 ? 'Specials' : `Season ${se.season}`;
    const aired = seasonAired(eps);
    body.push(el('div', { className: 'season' },
      el('div', { className: 'sh' },
        mon ? monToggle(seasonOn, monCount && monCount < eps.length, `${label}: ${seasonOn ? 'stop monitoring' : 'monitor'}`, async () => {
          try { const r = await api(`/api/shows/${it.id}/season/${se.season}`, { method: 'PUT', body: { on: !seasonOn } }); if (r.queued) toast(`${r.queued} episodes queued`); }
          catch (e) { toast(e.message, true); }
          refresh();
        }) : null,
        el('div', { className: 'st' }, el('b', { textContent: `${label} · ${eps.length} ${eps.length === 1 ? 'episode' : 'episodes'}${have ? ` · ${have} downloaded` : ''}` }),
          aired ? el('small', { textContent: aired }) : null),
        el('button', { type: 'button', textContent: '⬇ season', onclick: () => { queue({ type: 'season', ...save(), season: se.season }, `${it.name} ${label.toLowerCase()}`); setTimeout(refresh, 600); } })),
      ...eps.map((e) => epRow(it, e, E[e.id] || {}, pr['e-' + e.id], mon, watch, refresh, ui))));
  }
  $('#shBody').replaceChildren(...body);
}

function monToggle(on, partial, label, fn) {
  return el('button', { type: 'button', className: 'montog' + (on ? ' on' : ''), textContent: on ? (partial ? '◈' : '◆') : '◇',
    title: label, 'aria-label': label, 'aria-pressed': on, onclick: fn });
}

function epRow(it, e, x, p, mon, watch, refresh, ui) {
  const bits = [airedText(e.airDate)].filter(Boolean);
  if (STATUS_TEXT[x.status]) bits.push(x.status === 'downloading' && x.progress ? `downloading ${Math.floor(x.progress * 100)}%` : STATUS_TEXT[x.status] + (x.size ? ` (${fmtSize(x.size)})` : ''));
  if (x.shrinking !== undefined) bits.push(x.shrinking ? `shrinking ${Math.floor(x.shrinking * 100)}%` : 'waiting to shrink');
  if (x.status === 'failed' && x.error) bits.push(x.error);
  if (p && p.watched) bits.push('watched');
  else if (p && p.pos >= 15) bits.push(p.dur ? `${Math.max(1, Math.round((p.dur - p.pos) / 60))} min left` : 'started');
  const watched = !!(p && p.watched);
  return el('div', { className: 'ep' + (watched ? ' seen' : '') + (x.status === 'downloaded' ? ' have' : '') },
    mon ? monToggle(x.monitored, false, `Episode ${e.num}: ${x.monitored ? 'stop monitoring' : 'monitor'}`, async () => {
      try { const r = await api(`/api/shows/${it.id}/episode/${e.id}`, { method: 'PUT', body: { on: !x.monitored } }); if (r.queued) toast('Episode queued for download'); }
      catch (err) { toast(err.message, true); }
      refresh();
    }) : null,
    el('div', { className: 'et' }, el('span', { textContent: `${e.num}. ${e.title || 'Episode ' + e.num}`, title: e.title }),
      bits.length ? el('small', { className: x.status === 'failed' ? 'err' : '', textContent: bits.join(' · ') }) : null),
    el('button', { type: 'button', className: 'seenbtn' + (watched ? ' on' : ''), textContent: watched ? '✓' : '○', title: watched ? 'Mark as not watched' : 'Mark as watched',
      'aria-label': `${watched ? 'Mark as not watched' : 'Mark as watched'}: episode ${e.num}`, 'aria-pressed': watched, onclick: async () => {
        try { await api('/api/progress/e-' + e.id, { method: 'PUT', body: { pos: watched ? 0 : (p && p.dur) || 0, dur: (p && p.dur) || 0, watched: !watched } }); } catch (err) { toast(err.message, true); }
        refresh();
      } }),
    el('button', { type: 'button', className: 'solid', textContent: '▶', title: x.playable ? 'Watch (downloaded copy)' : 'Watch', 'aria-label': 'Watch episode ' + e.num, onclick: () => watch(e) }),
    x.status === 'downloaded' || x.status === 'queued' || x.status === 'downloading' ? null
      : el('button', { type: 'button', textContent: '⬇', 'aria-label': 'Download episode ' + e.num, onclick: () => { queue({ type: 'episode', seriesId: it.id, kids: ui.kid.kids, size: ui.size, episodeId: e.id }, `${it.name} ${sxe(e)}`); setTimeout(refresh, 600); } }));
}

// Sonarr's "Add Series" choices: which episodes, new seasons, specials.
function monitorPanel(it, mon, ui, refresh) {
  const o = TV.opts || { monitor: { all: 'All episodes' }, newSeasons: { all: 'All new seasons' }, defaults: {} };
  const cur = mon || o.defaults || {};
  const sel = (map, v, label) => el('select', { 'aria-label': label }, ...Object.entries(map).map(([value, textContent]) => el('option', { value, textContent, selected: value === v })));
  const monSel = sel(o.monitor, cur.monitor || 'all', 'Monitor');
  const newSel = sel(o.newSeasons, cur.newSeasons || 'all', 'Monitor new seasons');
  const spec = el('input', { type: 'checkbox', checked: !!cur.specials });
  const help = el('p', { className: 'muted', textContent: MONITOR_HELP[monSel.value] || '' });
  monSel.onchange = () => { help.textContent = MONITOR_HELP[monSel.value] || ''; };
  const save = async () => {
    const body = { id: it.id, monitor: monSel.value, newSeasons: newSel.value, specials: spec.checked, kids: ui.kid.kids, size: ui.size };
    try {
      const r = await api(mon ? '/api/shows/' + it.id : '/api/shows', { method: mon ? 'PUT' : 'POST', body });
      toast(`${mon ? 'Monitoring updated' : 'Now monitoring ' + it.name}${r.queued ? ` · ${r.queued} ${r.queued === 1 ? 'episode' : 'episodes'} queued` : ''}`);
      ui.panel = false; countShows();
    } catch (e) { toast(e.message, true); }
    refresh();
  };
  return el('div', { className: 'panel monpanel' },
    el('label', {}, 'Monitor', monSel), help,
    el('label', {}, 'Monitor new seasons', newSel),
    el('label', { className: 'chk' }, spec, el('span', { textContent: 'Monitor specials (season 0)' })),
    el('p', { className: 'muted', textContent: 'Monitored episodes you don’t have are downloaded as soon as your provider has them. You can switch seasons and episodes on or off below with ◆ / ◇.' }),
    el('div', { className: 'row' },
      el('button', { type: 'button', className: 'solid', textContent: mon ? 'save' : 'start monitoring', onclick: save }),
      mon ? el('button', { type: 'button', textContent: 'stop monitoring', onclick: async () => {
        if (!confirm(`Stop monitoring ${it.name}? Episodes you already downloaded are kept.`)) return;
        try { await api('/api/shows/' + it.id, { method: 'DELETE' }); toast('Stopped monitoring ' + it.name); ui.panel = false; countShows(); } catch (e) { toast(e.message, true); }
        refresh();
      } }) : null));
}
