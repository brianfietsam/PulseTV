'use strict';
/* TV mode: the PulseTV Android TV app (a WebView around this web app), or ?tv=1 in a browser.
   - D-pad: arrow keys move focus to the nearest control in that direction (spatial navigation),
     kept inside whichever dialog is open. The player keeps Up/Down for changing channels.
   - Back (from the app), media and channel keys.
   - The web app reloads itself when a new version is deployed, but only while nothing is playing,
     so a release shows up on every TV without reinstalling anything.
   Nothing here runs outside TV mode. */
const TvMode = (() => {
  const native = window.PulseTVNative || null;           // bridge added by the Android app (android/)
  let on = !!native || /PulseTV-AndroidTV/.test(navigator.userAgent);
  try {
    const p = new URLSearchParams(location.search).get('tv');
    if (p === '1') sessionStorage.setItem('ltv.tv', '1');
    if (p === '0') sessionStorage.removeItem('ltv.tv');
    on = on || sessionStorage.getItem('ltv.tv') === '1';
  } catch { /* storage blocked */ }

  const call = (fn, ...a) => { try { if (native && typeof native[fn] === 'function') return native[fn](...a); } catch { /* old app */ } return undefined; };
  const T = {
    on,
    native: !!native,
    deviceName: () => String(call('deviceName') || 'Android TV'),
    appVersion: () => String(call('appVersion') || ''),
  };
  if (!on) return T;
  document.documentElement.classList.add('tv');

  const q = (s) => document.querySelector(s);
  const shown = (s) => { const e = q(s); return !!e && !e.hidden; };
  const typing = () => { const a = document.activeElement; return !!a && /^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName); };

  /* ---------------- spatial navigation ---------------- */
  const FOCUSABLE = 'button:not([disabled]), a[href], input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), video, [tabindex]:not([tabindex="-1"])';
  // The topmost open dialog wins; focus never leaves it with the D-pad.
  const LAYERS = ['#pinDlg', '#picker', '#sheet', '#menu', '#stage', '#cloud', '#login'];
  const scope = () => { for (const s of LAYERS) if (shown(s)) return q(s); return document.body; };
  const visible = (e) => {
    if (e.closest('[hidden]')) return false;
    const r = e.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const cs = getComputedStyle(e);
    return cs.visibility !== 'hidden' && cs.display !== 'none';
  };
  // A control inside another focusable one (the ☆ inside a guide channel cell) is not a separate stop:
  // the D-pad moves between whole cells. (The player has its own favorite button.)
  const OUTER = 'button, a[href], [tabindex]:not([tabindex="-1"])';
  const nested = (e) => { const p = e.parentElement && e.parentElement.closest(OUTER); return !!p && p !== e; };
  // tabindex=-1 / aria-hidden: mouse-only helpers (a row's ‹ › scroll arrows), not D-pad stops.
  const skipped = (e) => e.getAttribute('tabindex') === '-1' || e.getAttribute('aria-hidden') === 'true';
  const candidates = (root) => [...root.querySelectorAll(FOCUSABLE)].filter((e) => !skipped(e) && !nested(e) && visible(e));

  // Nearest element in a direction: distance along the direction, plus a penalty for drifting sideways.
  function pick(from, dir, list) {
    const a = from.getBoundingClientRect();
    const ac = { x: a.left + a.width / 2, y: a.top + a.height / 2 };
    let best = null, bestScore = Infinity;
    for (const e of list) {
      if (e === from || e.contains(from) || from.contains(e)) continue;
      const b = e.getBoundingClientRect();
      let main, side, overlap;
      if (dir === 'ArrowRight' || dir === 'ArrowLeft') {
        main = dir === 'ArrowRight' ? b.left - a.right : a.left - b.right;
        if (main < -a.width / 2) continue;                     // not in that direction
        overlap = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (overlap <= 0) continue;                            // Left/Right stay on the same line (end of a row: stay)
        side = 0;
      } else {
        main = dir === 'ArrowDown' ? b.top - a.bottom : a.top - b.bottom;
        if (main < -a.height / 2) continue;
        overlap = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        side = overlap > 0 ? 0 : Math.abs((b.left + b.width / 2) - ac.x);
      }
      // Up/Down in the guide: prefer a program airing at the same time over the channel name.
      const score = Math.max(0, main) + side * 3 - (overlap > 0 ? Math.min(overlap, 40) : 0);
      if (score < bestScore) { bestScore = score; best = e; }
    }
    return best;
  }

  function focusEl(e) {
    if (!e) return false;
    e.focus({ preventScroll: true });
    e.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    return document.activeElement === e;
  }

  // The guide re-renders its rows (search, refresh every few minutes), which drops focus. Remember
  // what had it, so the next key press continues from the same channel or program in the new rows.
  let last = null;
  document.addEventListener('focusin', (e) => {
    const t = e.target;
    if (t && t.classList && t.classList.length) last = { cls: t.classList[0], title: t.getAttribute('title') || '', text: (t.textContent || '').trim().slice(0, 80) };
  });
  function refind(root) {
    if (!last) return null;
    const same = [...root.querySelectorAll('.' + CSS.escape(last.cls))].filter(visible);
    return same.find((e) => (e.getAttribute('title') || '') === last.title && (e.textContent || '').trim().slice(0, 80) === last.text)
      || same.find((e) => last.title && (e.getAttribute('title') || '') === last.title) || null;
  }

  function startFocus(root) {
    const again = refind(root);
    if (again) return focusEl(again);
    const pref = root === document.body
      ? q('#pivot button.on') || q('#pivot button')
      : root.querySelector('.solid:not([hidden]), button:not([disabled])');
    if (pref && visible(pref)) return focusEl(pref);
    return focusEl(candidates(root)[0]);
  }

  function move(dir) {
    const root = scope();
    const cur = document.activeElement;
    if (!cur || cur === document.body || !root.contains(cur) || !visible(cur)) return startFocus(root);
    const next = pick(cur, dir, candidates(root));
    if (next) return focusEl(next);
    // Nothing further that way: let a scroller reveal more (the guide loads more channels as it scrolls).
    const sc = cur.closest('#rows, .sh-in, .pk-list, .view.page, #pane');
    if (sc && (dir === 'ArrowDown' || dir === 'ArrowUp')) sc.scrollBy({ top: (dir === 'ArrowDown' ? 1 : -1) * sc.clientHeight * 0.6 });
    return false;
  }

  /* ---------------- keys ---------------- */
  const ARROWS = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];
  const video = () => q('#video');
  function togglePlay() { const v = video(); if (!v || !shown('#stage')) return; if (v.paused) v.play().catch(() => {}); else v.pause(); }

    addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    const k = e.key;
    if (k === 'MediaPlayPause' || k === 'MediaPlay' || k === 'MediaPause') { e.preventDefault(); togglePlay(); return; }
    if (k === 'MediaStop') { e.preventDefault(); if (shown('#stage')) T.back(); return; }
    if ((k === 'ChannelUp' || k === 'ChannelDown') && shown('#stage') && typeof zap === 'function') { e.preventDefault(); zap(k === 'ChannelUp' ? -1 : 1); return; }
    if (k === 'MediaFastForward' || k === 'MediaRewind') { const v = video(); if (v && shown('#stage')) { e.preventDefault(); v.currentTime = Math.max(0, v.currentTime + (k === 'MediaRewind' ? -10 : 30)); } return; }
    if (!ARROWS.includes(k)) return;
    const a = document.activeElement;
    // In the player Up/Down change the channel (app.js); Left/Right still move between its buttons.
    if (shown('#stage') && !shown('#menu') && !shown('#sheet') && (k === 'ArrowUp' || k === 'ArrowDown') && !typing()) return;
    // Text fields keep Left/Right for the cursor; Up/Down leave the field.
    if (typing() && (k === 'ArrowLeft' || k === 'ArrowRight') && a.tagName !== 'SELECT') {
      const v = a.value || '', s = a.selectionStart, end = a.selectionEnd;
      const atEdge = s == null || (k === 'ArrowLeft' ? s === 0 && end === 0 : s === v.length);
      if (!atEdge) return;
    }
    // Left/Right on the video: seek (recordings, movies; live within what the server buffered).
    if (a && a.tagName === 'VIDEO' && (k === 'ArrowLeft' || k === 'ArrowRight') && isFinite(a.duration)) {
      e.preventDefault(); a.currentTime = Math.max(0, a.currentTime + (k === 'ArrowLeft' ? -10 : 10)); return;
    }
    e.preventDefault();
    move(k);
  });

  // Enter on the video toggles play/pause (the built-in controls cannot be reached with a D-pad).
  addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && document.activeElement === video()) { e.preventDefault(); togglePlay(); }
  });

  /* ---------------- Back (called by the Android app) ---------------- */
  // Returns true when Back closed something; false means "nothing left to close" and the app may exit.
  T.back = () => {
    if (shown('#pinDlg')) { q('#pinClose').click(); startFocus(scope()); return true; }
    if (shown('#picker')) { q('#pkClose').click(); return true; }
    if (shown('#sheet') || shown('#menu') || shown('#stage')) {
      dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      setTimeout(() => { if (!scope().contains(document.activeElement)) startFocus(scope()); }, 50);
      return true;
    }
    if (shown('#cloud') && shown('#clPair') && shown('#clBack')) { q('#clBack').click(); return true; }
    if (typing()) { document.activeElement.blur(); startFocus(scope()); return true; }
    const guide = q('#pivot [data-view="guide"]');
    if (!shown('#cloud') && guide && !guide.classList.contains('on')) { guide.click(); focusEl(guide); return true; }
    return false;
  };

  /* ---------------- playing state (keeps the screen on, holds app updates) ---------------- */
  const playing = () => { const v = video(); return !!v && shown('#stage') && !v.paused && !v.ended; };
  let lastPlaying = null;
  function report() { const p = playing(); if (p !== lastPlaying) { lastPlaying = p; call('setPlaying', p); } }
  const v0 = video();
  if (v0) for (const ev of ['play', 'playing', 'pause', 'ended', 'emptied']) v0.addEventListener(ev, report);
  setInterval(report, 5000);

  /* ---------------- web app updates ---------------- */
  // version.json is written by every build (scripts/build-web.js). When a release changes it,
  // reload at the next quiet moment: no video, no dialog, nobody typing.
  const CHECK_EVERY = 10 * 60000;
  let loaded = null;
  const fetchVersion = () => fetch('/version.json', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const idle = () => !playing() && !shown('#stage') && !shown('#sheet') && !shown('#menu') && !shown('#picker') && !shown('#pinDlg') && !typing();
  let pending = false;
  async function checkWeb() {
    const v = await fetchVersion();
    if (!v || !v.commit) return;
    if (!loaded) { loaded = v; return; }
    if (v.commit !== loaded.commit || v.version !== loaded.version) pending = v;
    if (pending && idle()) {
      try { sessionStorage.setItem('ltv.tv.updated', pending.version || ''); } catch { /* ignore */ }
      location.reload();
    }
  }
  if (window.PULSE_MODE === 'cloud') {
    checkWeb();
    setInterval(checkWeb, CHECK_EVERY);
    // Coming back to the app (Home button, then PulseTV again) is a good moment to pick up a release.
    document.addEventListener('visibilitychange', () => { if (!document.hidden) checkWeb(); });
    setInterval(() => { if (pending && idle()) checkWeb(); }, 30000);
    try {
      const was = sessionStorage.getItem('ltv.tv.updated');
      if (was != null) { sessionStorage.removeItem('ltv.tv.updated'); setTimeout(() => typeof toast === 'function' && toast(`PulseTV updated${was ? ' to ' + was : ''}`), 1500); }
    } catch { /* ignore */ }
  }
  T.checkWeb = checkWeb;

  // First focus once the app (or the sign-in screen) is on screen, so the remote works without a pointer.
  const firstFocus = setInterval(() => {
    if (document.activeElement && document.activeElement !== document.body) { clearInterval(firstFocus); return; }
    if (startFocus(scope())) clearInterval(firstFocus);
  }, 500);
  setTimeout(() => clearInterval(firstFocus), 20000);

  return T;
})();
