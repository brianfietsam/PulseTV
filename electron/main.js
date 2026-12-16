'use strict';
// PrimeTV Server for Windows: runs in the tray, records and serves media, keeps the remote-access
// tunnel open and updates itself from the installer published on the PrimeTV website.
const { app, BrowserWindow, Tray, Menu, dialog, ipcMain, shell, nativeImage, clipboard } = require('electron');
const path = require('path');

// Keep the data folder of earlier versions (%APPDATA%\luxxetv) whatever the product is called.
app.setPath('userData', path.join(app.getPath('appData'), 'luxxetv'));

// Startup log: %APPDATA%\luxxetv\logs\main.log. A tray app has no console, so without this a
// failed start is invisible.
const fs = require('fs');
const LOG_DIR = path.join(app.getPath('userData'), 'logs');
const LOG = path.join(LOG_DIR, 'main.log');
try {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  if (fs.existsSync(LOG) && fs.statSync(LOG).size > 5e6) fs.renameSync(LOG, LOG + '.1');
} catch { /* logging is best effort */ }
const write = (level, args) => {
  const line = `${new Date().toISOString()} ${level} ${args.map((a) => (a instanceof Error ? a.stack : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}\n`;
  try { fs.appendFileSync(LOG, line); } catch { /* disk full / no access */ }
};
for (const [k, level] of [['log', 'INFO'], ['warn', 'WARN'], ['error', 'ERROR']]) {
  const orig = console[k].bind(console);
  console[k] = (...a) => { write(level, a); orig(...a); };
}
const fatal = (title, e) => {
  console.error(title, e);
  try { dialog.showErrorBox(title, `${e && e.stack ? e.stack : e}\n\nDetails are in ${LOG}`); } catch { /* before ready */ }
};
process.on('uncaughtException', (e) => fatal('PrimeTV Server error', e));
process.on('unhandledRejection', (e) => console.error('unhandled rejection', e));
console.log(`starting PrimeTV Server ${app.getVersion()} (${process.platform}-${process.arch}, electron ${process.versions.electron}) from ${process.execPath} args=${JSON.stringify(process.argv.slice(1))}`);

let start;
try { ({ start } = require('../server')); }
catch (e) { app.whenReady().then(() => { fatal('PrimeTV Server could not load', e); app.exit(1); }); }

let win, tray, srv, quitting = false, autoUpdater = null;
const icon = nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'icon.png'));
// A pixel-drawn 16 px cut of the logo (tray@2x.png is picked up on high-DPI screens): the full
// icon shrunk to 16 px loses its frame and guide.
const trayIcon = nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'tray.png'));
const log = (...a) => console.log('[app]', ...a);

// One copy at a time. If another copy already runs (it may be sitting in the tray), it is shown instead.
const primary = app.requestSingleInstanceLock();
if (!primary) { console.log('another copy is already running: asking it to show its window'); app.quit(); }
app.on('second-instance', () => showWindow());

function showWindow(hash = '') {
  if (!srv) return;
  if (!win) createWindow(hash);
  else if (hash) win.webContents.executeJavaScript(`location.hash = ${JSON.stringify(hash)}; window.openRemote && openRemote();`).catch(() => {});
  win.show(); win.focus();
}

function createWindow(hash = '') {
  win = new BrowserWindow({
    width: 1280, height: 820, backgroundColor: '#0e1116', title: 'PrimeTV Server', icon, autoHideMenuBar: true, show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true },
  });
  win.loadURL(`http://127.0.0.1:${srv.port}/?desktop=${srv.desktopToken}${hash}`);   // the fragment survives the sign-in redirect
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  // Closing hides to tray so recordings and remote access keep running.
  win.on('close', (e) => { if (!quitting) { e.preventDefault(); win.hide(); } });
  win.on('closed', () => { win = null; });
}

// ---- auto-update (electron-updater, generic feed = <website>/downloads/server) ----
function updaterShell() {
  if (!app.isPackaged) return null;   // dev runs (npm start) have nothing to update
  try { ({ autoUpdater } = require('electron-updater')); } catch (e) { log('electron-updater unavailable:', e.message); return null; }
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;   // if the user quits first, the update installs then
  autoUpdater.logger = { info: (m) => log('update:', m), warn: (m) => log('update warn:', m), error: (m) => log('update error:', m), debug: () => {} };
  const fwd = (name) => (data) => { if (srv) srv.updater.event(name, data); refreshTray(); };
  autoUpdater.on('download-progress', fwd('progress'));
  autoUpdater.on('update-downloaded', fwd('downloaded'));
  autoUpdater.on('update-not-available', fwd('none'));
  autoUpdater.on('error', (e) => fwd('error')({ message: e && e.message }));
  return {
    kind: 'electron',
    async check(feedUrl) {
      autoUpdater.setFeedURL({ provider: 'generic', url: feedUrl });
      await autoUpdater.checkForUpdates();
    },
    async install() {
      // Silent install, then start again: the server is back within a minute with the new version.
      setImmediate(() => { quitting = true; autoUpdater.quitAndInstall(true, true); });
    },
  };
}

function trayStatus() {
  if (!srv) return { remote: 'starting…', update: '' };
  const t = srv.tunnel.status(), c = srv.remote.status(), u = srv.updater.status();
  const remote = t.state === 'online' ? `Remote access: on (${c.state === 'online' ? 'linked to web app' : 'web app not linked'})`
    : t.state === 'off' ? 'Remote access: off' : t.state === 'error' ? 'Remote access: problem, see settings' : 'Remote access: connecting…';
  const update = u.state === 'ready' ? `Restart to update to ${u.latest}` : u.state === 'downloading' ? `Downloading update ${u.latest}… ${u.progress || 0}%` : '';
  return { remote, update, ready: u.state === 'ready', website: c.website };
}

function refreshTray() {
  if (!tray) return;
  const s = trayStatus();
  tray.setToolTip(`PrimeTV Server\n${s.remote}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open the PrimeTV web app', enabled: !!s.website, click: () => shell.openExternal(s.website) },
    { label: 'Open on this PC', click: () => showWindow() },
    { label: 'Pair a device…', click: () => showWindow('#remote') },
    { type: 'separator' },
    { label: s.remote, enabled: false },
    { label: 'Copy server address', enabled: !!(srv && srv.tunnel.url()), click: () => clipboard.writeText(srv.tunnel.url()) },
    { type: 'separator' },
    s.ready ? { label: s.update, click: () => srv.updater.install({ force: false }).catch((e) => dialog.showMessageBox({ type: 'info', message: e.message, buttons: ['OK'] })) }
      : { label: s.update || 'Check for updates', enabled: !s.update && app.isPackaged, click: () => srv.updater.check().then(refreshTray) },
    { label: 'Start with Windows', type: 'checkbox', checked: app.getLoginItemSettings().openAtLogin,
      click: (i) => { app.setLoginItemSettings({ openAtLogin: i.checked, args: ['--hidden'] }); } },
    { type: 'separator' },
    { label: 'Quit (stops recordings and remote access)', click: () => app.quit() },
  ]));
}

// "Start with Windows" is a Run entry holding the program's path. Each rename changed the
// program ("LuxxeTV Server.exe", then "PulseTV Server.exe", now "PrimeTV Server.exe"), so an
// upgraded PC still points at the old file, which the update removed. Point any such entry (same name, other path) at this program.
function repointAutoStart() {
  if (!app.isPackaged || process.platform !== 'win32') return;
  try {
    const items = app.getLoginItemSettings({ args: ['--hidden'] }).launchItems || [];
    const here = path.resolve(process.execPath).toLowerCase();
    const stale = items.find((i) => i.enabled && i.path && path.resolve(i.path).toLowerCase() !== here);
    if (!stale) return;
    app.setLoginItemSettings({ openAtLogin: true, args: ['--hidden'] });
    console.log(`start with Windows: moved from ${stale.path} to ${process.execPath}`);
  } catch (e) { console.warn('start with Windows: could not check', e); }
}

app.whenReady().then(async () => {
  if (!primary || !start) return;
  ipcMain.handle('pick-folder', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], title: 'Choose folder' });
    return r.canceled ? null : r.filePaths[0];
  });
  try {
    srv = await start({ dataDir: app.getPath('userData'), shell: updaterShell() });
  } catch (e) {
    console.error('server failed to start', e);
    const inUse = e.code === 'EADDRINUSE';
    dialog.showErrorBox('PrimeTV Server could not start', inUse
      ? `Port ${e.port || 8484} is already in use. An older PrimeTV may still be running: quit it from its tray icon (or Task Manager), then start PrimeTV Server again.\n\nDetails are in ${LOG}`
      : `${e.message}\n\nDetails are in ${LOG}`);
    return app.exit(1);
  }
  console.log(`server listening on http://127.0.0.1:${srv.port}/`);
  // A server should come back after a reboot: turn auto-start on the first time it runs.
  if (app.isPackaged && !srv.cfg.get().autoStartSet) {
    app.setLoginItemSettings({ openAtLogin: true, args: ['--hidden'] });
    srv.cfg.update({ autoStartSet: true });
  }
  repointAutoStart();
  tray = new Tray(trayIcon.isEmpty() ? icon.resize({ width: 16, height: 16 }) : trayIcon);
  tray.on('click', () => showWindow());
  srv.tunnel.on('status', refreshTray);
  refreshTray();
  setInterval(refreshTray, 30000).unref();
  createWindow();
  // First run (nothing set up yet): show the window so the owner can add a playlist and pair the web app.
  if (!process.argv.includes('--hidden')) win.show();
});

app.on('before-quit', async (e) => {
  if (quitting && !srv) return;
  quitting = true;
  if (srv) { e.preventDefault(); const s = srv; srv = null; await s.shutdown().catch(() => {}); app.quit(); }
});
app.on('window-all-closed', () => { /* keep running in tray */ });
