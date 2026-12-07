'use strict';
// Auto-update from the server installer hosted on the website:
//   <website>/downloads/server/latest.yml   (written by electron-builder next to the installer)
//   <website>/downloads/server/PulseTV-Server-Setup-<version>.exe
//
// In the Windows app (Electron) the shell downloads and runs the installer through electron-updater;
// this module decides *when*: never while a recording runs, a scheduled recording is about to start,
// someone is watching, or a file is being shrunk. Headless installs (npm run serve) only report that
// a new version is available.
const CHECK_EVERY = 4 * 3600000;
const IDLE_TICK = 60000;

function parseLatestYml(text) {
  const get = (k) => { const m = new RegExp(`^${k}:\\s*['"]?([^'"\\n]+?)['"]?\\s*$`, 'm').exec(text); return m ? m[1] : ''; };
  return { version: get('version'), path: get('path'), sha512: get('sha512'), releaseDate: get('releaseDate') };
}

// 1.2.10 > 1.2.9; a pre-release (1.3.0-beta.1) sorts before its release.
function cmpVersion(a, b) {
  const pa = String(a || '').replace(/^v/, '').split('-'), pb = String(b || '').replace(/^v/, '').split('-');
  const na = pa[0].split('.').map((n) => parseInt(n, 10) || 0), nb = pb[0].split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) if ((na[i] || 0) !== (nb[i] || 0)) return (na[i] || 0) > (nb[i] || 0) ? 1 : -1;
  if (pa[1] && !pb[1]) return -1;
  if (!pa[1] && pb[1]) return 1;
  return String(pa[1] || '').localeCompare(String(pb[1] || ''), undefined, { numeric: true });
}

class Updater {
  constructor({ cfg, current, website, shell, busy, log }) {
    this.cfg = cfg; this.current = current; this.website = website;
    this.shell = shell || null;           // { kind:'electron', check(feedUrl), install() }
    this.busy = busy || (() => '');       // returns a reason string while it is not safe to restart
    this.log = log || ((...a) => console.log('[update]', ...a));
    this.st = { state: 'idle', latest: '', available: false, downloaded: false, progress: 0, error: '', lastCheck: 0, waitingFor: '' };
  }

  feedUrl() { const w = this.website(); return w ? `${w}/downloads/server` : ''; }
  mode() { return this.shell && this.shell.kind === 'electron' ? 'auto' : 'manual'; }
  auto() { return this.cfg.get().autoUpdate !== false; }

  status() {
    return { ...this.st, current: this.current, mode: this.mode(), auto: this.auto(), feed: this.feedUrl(),
      download: this.st.path && this.feedUrl() ? `${this.feedUrl()}/${encodeURIComponent(this.st.path)}` : '' };
  }

  start() {
    this.stop();
    this.checkTimer = setInterval(() => this.check().catch(() => {}), CHECK_EVERY);
    this.idleTimer = setInterval(() => this.tick().catch(() => {}), IDLE_TICK);
    this.checkTimer.unref(); this.idleTimer.unref();
    this.first = setTimeout(() => this.check().catch(() => {}), 15000);
    this.first.unref();
  }
  stop() { clearInterval(this.checkTimer); clearInterval(this.idleTimer); clearTimeout(this.first); }

  async check() {
    const feed = this.feedUrl();
    if (!feed) { this.st = { ...this.st, state: 'idle', error: 'No website configured' }; return this.status(); }
    this.st.state = 'checking'; this.st.error = '';
    try {
      const r = await fetch(`${feed}/latest.yml`, { headers: { 'Cache-Control': 'no-cache' } });
      if (r.status === 404) throw new Error('No server installer has been published on the website yet');
      if (!r.ok) throw new Error(`Update feed replied HTTP ${r.status}`);
      const y = parseLatestYml(await r.text());
      if (!y.version) throw new Error('Update feed is missing a version');
      const available = cmpVersion(y.version, this.current) > 0;
      Object.assign(this.st, { latest: y.version, path: y.path, available, lastCheck: Date.now(), state: available ? 'available' : 'current' });
      if (!available) this.st.downloaded = false;
      if (available && this.mode() === 'auto' && this.auto() && !this.st.downloaded) {
        this.st.state = 'downloading';
        this.log(`version ${y.version} available (running ${this.current}); downloading`);
        await this.shell.check(feed);      // electron-updater downloads and reports back through event()
      }
    } catch (e) {
      Object.assign(this.st, { state: 'error', error: e.message, lastCheck: Date.now() });
    }
    return this.status();
  }

  // Events from the Electron shell (electron-updater).
  event(name, data = {}) {
    if (name === 'progress') { this.st.state = 'downloading'; this.st.progress = Math.round(data.percent || 0); }
    else if (name === 'downloaded') { Object.assign(this.st, { state: 'ready', downloaded: true, progress: 100, latest: data.version || this.st.latest }); this.log(`version ${this.st.latest} downloaded; installs when the server is idle`); this.tick().catch(() => {}); }
    else if (name === 'error') { Object.assign(this.st, { state: 'error', error: String(data.message || data) }); }
    else if (name === 'none') { Object.assign(this.st, { state: 'current', available: false }); }
  }

  async tick() {
    if (!this.st.downloaded || !this.auto() || this.mode() !== 'auto') return false;
    const why = this.busy();
    this.st.waitingFor = why || '';
    if (why) return false;
    return this.install({ force: false });
  }

  async install({ force = false } = {}) {
    if (this.mode() !== 'auto') throw new Error('This server was not installed with the Windows installer: download the new version from the website');
    if (!this.st.downloaded) {
      if (!this.st.available) throw new Error('No update to install');
      await this.check();
      throw new Error('The update is still downloading, try again in a minute');
    }
    const why = this.busy();
    if (why && !force) throw new Error(`Not now: ${why}`);
    this.st.state = 'installing';
    this.log(`installing ${this.st.latest}${why ? ` (forced while ${why})` : ''}`);
    await this.shell.install();
    return true;
  }
}

module.exports = { Updater, parseLatestYml, cmpVersion };
