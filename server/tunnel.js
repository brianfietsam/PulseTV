'use strict';
require('./env');   // PRIMETV_* settings (PULSETV_* and LUXXETV_* still accepted)
// Gives the server a public https:// address so the web app on Firebase Hosting can reach it from
// anywhere (a page served over https cannot call a plain http:// LAN address).
//
// Providers:
//   cloudflare        Cloudflare quick tunnel: no account, random *.trycloudflare.com address that
//                     changes on every start. The address is published to the cloud directory, so
//                     the web app always finds the current one. cloudflared is downloaded if missing.
//   cloudflare-token  Cloudflare named tunnel (your own hostname, stable). Paste the tunnel token and
//                     the public URL you routed to http://localhost:<port> in the Cloudflare dashboard.
//   tailscale         Tailscale Funnel (public https://<pc>.<tailnet>.ts.net) or Tailscale Serve
//                     (only devices signed in to your tailnet). Needs Tailscale installed and logged in.
//   manual            You run your own reverse proxy / port-forward; enter its https:// URL.
//   none              LAN only.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, execFile } = require('child_process');
const { EventEmitter } = require('events');

const PROVIDERS = ['cloudflare', 'cloudflare-token', 'tailscale', 'manual', 'none'];
const QUICK_URL = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;
const CHECK_EVERY = 60000;
const MAX_FAILS = 3;
const WIN = process.platform === 'win32';

const parseQuickUrl = (text) => { const m = QUICK_URL.exec(String(text || '')); return m ? m[0].toLowerCase() : null; };
const cleanUrl = (u) => {
  u = String(u || '').trim().replace(/\/+$/, '');
  if (!u) return '';
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  try { const x = new URL(u); return x.origin + x.pathname.replace(/\/+$/, ''); } catch { return ''; }
};

function cloudflaredAsset() {
  const arch = { x64: 'amd64', arm64: 'arm64', arm: 'arm', ia32: '386' }[process.arch];
  if (!arch) return null;
  if (WIN) return `cloudflared-windows-${arch}.exe`;
  if (process.platform === 'linux') return `cloudflared-linux-${arch}`;
  return null;   // macOS ships as a .tgz: install with `brew install cloudflared`
}

function which(name) {
  const exts = WIN ? ['.exe', '.cmd', ''] : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    for (const e of exts) {
      const f = path.join(dir, name + e);
      try { if (fs.statSync(f).isFile()) return f; } catch { /* keep looking */ }
    }
  }
  return null;
}
const exists = (f) => { try { return fs.statSync(f).isFile(); } catch { return false; } };

function run(file, args, timeoutMs = 20000) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out: String(stdout || ''), err: String(stderr || ''), killed: !!(err && err.killed) });
    });
  });
}

class Tunnel extends EventEmitter {
  constructor({ cfg, dataDir, getPort, instanceId, log, defaultProvider }) {
    super();
    this.cfg = cfg; this.getPort = getPort; this.instanceId = instanceId;
    this.defaultProvider = defaultProvider || (() => 'none');
    this.binDir = path.join(dataDir, 'bin');
    this.log = log || ((...a) => console.log('[tunnel]', ...a));
    this.proc = null; this.timer = null; this.checkTimer = null;
    this.stopped = true; this.backoff = 2000; this.fails = 0; this.gen = 0;
    this.st = { provider: 'none', state: 'off', url: '', error: '', detail: '', since: Date.now() };
  }

  settings() { return this.cfg.get().remote || {}; }
  provider() {
    // Unset = a Cloudflare quick tunnel once the server is linked to a website, otherwise LAN only.
    const p = process.env.PRIMETV_TUNNEL || this.settings().tunnel || this.defaultProvider();
    return PROVIDERS.includes(p) ? p : 'none';
  }
  status() { return { ...this.st }; }
  url() { return this.st.state === 'online' ? this.st.url : ''; }

  set(patch) {
    const prevUrl = this.url();
    Object.assign(this.st, patch);
    if (patch.state) this.st.since = Date.now();
    const now = this.url();
    if (now !== prevUrl) this.emit('url', now);
    this.emit('status', this.status());
  }

  start() {
    this.stopped = false; this.backoff = 2000;
    this._launch();
  }

  async stop() {
    this.stopped = true; this.gen++;
    clearTimeout(this.timer); clearInterval(this.checkTimer);
    await this._teardown();
    this.set({ state: 'off', url: '', error: '', detail: '' });
  }

  async restart() { await this.stop(); this.start(); }

  async _teardown() {
    const p = this.proc; this.proc = null;
    if (p && p.exitCode === null) {
      await new Promise((r) => { p.once('exit', r); try { p.kill(); } catch { r(); } setTimeout(r, 3000); });
    }
    if (this.tsActive) {
      this.tsActive = false;
      const ts = this._tailscalePath();
      if (ts) await run(ts, [this.tsMode === 'serve' ? 'serve' : 'funnel', '--https=443', 'off'], 10000);
    }
  }

  _retry(reason) {
    if (this.stopped) return;
    const wait = this.backoff;
    this.backoff = Math.min(this.backoff * 2, 5 * 60000);
    this.set({ state: 'error', url: '', error: reason, detail: `retrying in ${Math.round(wait / 1000)} s` });
    this.log(`${this.st.provider}: ${reason}; retrying in ${Math.round(wait / 1000)} s`);
    clearTimeout(this.timer);
    const gen = this.gen;
    this.timer = setTimeout(() => { if (gen === this.gen) this._teardown().then(() => this._launch()); }, wait);
  }

  async _launch() {
    if (this.stopped) return;
    const gen = ++this.gen;
    const provider = this.provider();
    clearInterval(this.checkTimer);
    this.fails = 0;
    this.set({ provider, state: provider === 'none' ? 'off' : 'starting', url: '', error: '', detail: '' });
    try {
      if (provider === 'none') return;
      if (provider === 'manual') {
        const url = cleanUrl(this.settings().publicUrl);
        if (!url) throw new Error('Enter the public https:// address of your reverse proxy');
        this.set({ state: 'online', url, detail: 'manual address' });
      } else if (provider === 'cloudflare' || provider === 'cloudflare-token') {
        await this._cloudflared(provider, gen);
      } else if (provider === 'tailscale') {
        await this._tailscale(gen);
      }
      if (gen === this.gen && !this.stopped) this._watch(gen);
    } catch (e) {
      if (gen === this.gen) this._retry(e.message);
    }
  }

  // ---- cloudflared ----
  async cloudflaredPath({ install = true } = {}) {
    const custom = (this.settings().cloudflaredPath || '').trim();
    if (custom) { if (exists(custom)) return custom; throw new Error(`cloudflared not found at ${custom}`); }
    const local = path.join(this.binDir, WIN ? 'cloudflared.exe' : 'cloudflared');
    const found = which('cloudflared') || (WIN && [path.join(process.env.ProgramFiles || 'C:\\Program Files', 'cloudflared', 'cloudflared.exe'), path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'cloudflared', 'cloudflared.exe')].find(exists)) || (exists(local) && local);
    if (found) return found;
    if (!install) return null;
    const asset = cloudflaredAsset();
    if (!asset) throw new Error('Install cloudflared (on a Mac: brew install cloudflared), then try again');
    this.set({ detail: 'downloading cloudflared…' });
    const base = process.env.PRIMETV_CLOUDFLARED_BASE || 'https://github.com/cloudflare/cloudflared/releases/latest/download';
    const r = await fetch(`${base}/${asset}`, { redirect: 'follow' });
    if (!r.ok) throw new Error(`Could not download cloudflared (HTTP ${r.status})`);
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 1e6) throw new Error('Downloaded cloudflared looks incomplete');
    fs.mkdirSync(this.binDir, { recursive: true });
    fs.writeFileSync(local + '.part', buf, { mode: 0o755 });
    fs.renameSync(local + '.part', local);
    this.log('downloaded', asset, `(${Math.round(buf.length / 1e6)} MB)`);
    return local;
  }

  async _cloudflared(provider, gen) {
    const bin = await this.cloudflaredPath();
    if (gen !== this.gen) return;
    const port = this.getPort();
    const env = { ...process.env };
    let args, fixedUrl = '';
    if (provider === 'cloudflare') {
      args = ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`];
    } else {
      const token = (this.settings().cloudflareToken || '').trim();
      fixedUrl = cleanUrl(this.settings().publicUrl);
      if (!token) throw new Error('Paste your Cloudflare tunnel token');
      if (!fixedUrl) throw new Error('Enter the public hostname you routed to this tunnel');
      args = ['tunnel', '--no-autoupdate', 'run'];
      env.TUNNEL_TOKEN = token;   // keeps the token out of the process list
    }
    this.set({ detail: 'connecting to Cloudflare…' });
    const p = spawn(bin, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    this.proc = p;
    let tail = '';
    const onData = (d) => {
      const s = d.toString();
      tail = (tail + s).slice(-4000);
      if (gen !== this.gen) return;
      if (provider === 'cloudflare') {
        const url = parseQuickUrl(s);
        if (url && url !== this.st.url) { this.backoff = 2000; this.set({ state: 'online', url, error: '', detail: 'Cloudflare quick tunnel' }); this.log('online at', url); }
      } else if (/Registered tunnel connection/i.test(s) && this.st.state !== 'online') {
        this.backoff = 2000; this.set({ state: 'online', url: fixedUrl, error: '', detail: 'Cloudflare named tunnel' }); this.log('online at', fixedUrl);
      }
    };
    p.stdout.on('data', onData); p.stderr.on('data', onData);
    p.on('error', (e) => { if (gen === this.gen) this._retry('cloudflared failed to start: ' + e.message); });
    p.on('exit', (code) => {
      if (this.proc === p) this.proc = null;
      if (gen !== this.gen || this.stopped) return;
      const last = tail.trim().split('\n').filter((l) => /ERR|error|failed/i.test(l)).pop() || '';
      this._retry(`cloudflared exited (${code})${last ? ': ' + last.replace(/^\S+\s+(ERR|INF)\s*/, '').slice(0, 200) : ''}`);
    });
  }

  // ---- tailscale ----
  _tailscalePath() {
    const custom = (this.settings().tailscalePath || '').trim();
    if (custom) return exists(custom) ? custom : null;
    return which('tailscale') || [
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe'),
      '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
    ].find(exists) || null;
  }

  async _tailscale(gen) {
    const ts = this._tailscalePath();
    if (!ts) throw new Error('Tailscale is not installed (get it from tailscale.com/download and sign in)');
    const st = await run(ts, ['status', '--json'], 10000);
    let info = {};
    try { info = JSON.parse(st.out); } catch { /* not running */ }
    if (info.BackendState !== 'Running' || !info.Self) throw new Error('Tailscale is not signed in or not running');
    const host = String(info.Self.DNSName || '').replace(/\.$/, '');
    if (!host) throw new Error('This PC has no Tailscale DNS name (turn on MagicDNS and HTTPS certificates in the Tailscale admin console)');
    const mode = this.settings().tailscaleMode === 'serve' ? 'serve' : 'funnel';
    this.set({ detail: `starting tailscale ${mode}…` });
    const r = await run(ts, [mode, '--bg', String(this.getPort())], 25000);
    if (gen !== this.gen) return;
    const out = (r.out + '\n' + r.err).trim();
    const enable = /https:\/\/login\.tailscale\.com\/\S+/.exec(out);
    if (r.code !== 0 || r.killed) {
      throw new Error(enable ? `Turn on ${mode === 'funnel' ? 'Funnel' : 'HTTPS'} for this PC: ${enable[0]}` : `tailscale ${mode} failed: ${out.split('\n').pop() || r.code}`);
    }
    this.tsActive = true; this.tsMode = mode;
    this.set({ state: 'online', url: `https://${host}`, error: '', detail: mode === 'funnel' ? 'Tailscale Funnel (public)' : 'Tailscale Serve (your tailnet only)' });
    this.log('online at', `https://${host}`);
  }

  // ---- health: the public address must reach this very server ----
  _watch(gen) {
    clearInterval(this.checkTimer);
    if (process.env.PRIMETV_TUNNEL_NOCHECK) return;
    this.checkTimer = setInterval(() => this.check(gen).catch(() => {}), CHECK_EVERY);
    this.checkTimer.unref();
  }

  async check(gen = this.gen) {
    const url = this.url();
    if (!url || this.provider() === 'tailscale' && this.settings().tailscaleMode === 'serve') return true;   // tailnet-only: not reachable from here by design
    let good = false;
    try {
      const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 15000);
      const r = await fetch(`${url}/api/remote/ping`, { signal: ac.signal, headers: { 'Cache-Control': 'no-cache' } });
      clearTimeout(t);
      const j = await r.json().catch(() => ({}));
      good = r.ok && j.instance === this.instanceId;
    } catch { good = false; }
    if (gen !== this.gen) return good;
    if (good) { this.fails = 0; if (this.st.error) this.set({ error: '' }); return true; }
    this.fails++;
    this.log(`health check failed (${this.fails}/${MAX_FAILS}) for ${url}`);
    if (this.fails >= MAX_FAILS) this._retry('public address stopped answering');
    return false;
  }
}

module.exports = { Tunnel, PROVIDERS, parseQuickUrl, cleanUrl, cloudflaredAsset };
