'use strict';
// Folder browser for the web app's settings: it runs on another device, so it cannot open the
// server's native folder dialog. Lists sub-folders only (no files), admin-only (see index.js).
const fs = require('fs');
const path = require('path');
const os = require('os');

async function roots() {
  if (process.platform !== 'win32') return [{ name: '/', path: '/' }, { name: 'home', path: os.homedir() }];
  const out = [];
  for (const l of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
    const p = `${l}:\\`;
    try { await fs.promises.access(p); out.push({ name: `${l}:`, path: p }); } catch { /* no such drive */ }
  }
  out.push({ name: 'home', path: os.homedir() });
  return out;
}

async function listDirs(dir) {
  dir = String(dir || '').trim();
  if (!dir) return { path: '', parent: null, dirs: await roots(), roots: true };
  const abs = path.resolve(dir);
  let entries;
  try { entries = await fs.promises.readdir(abs, { withFileTypes: true }); }
  catch (e) { throw Object.assign(new Error(e.code === 'ENOENT' ? 'Folder not found' : e.code === 'EACCES' || e.code === 'EPERM' ? 'No permission to open this folder' : e.message), { status: 400 }); }
  const dirs = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.') && !/^\$|^System Volume Information$/i.test(e.name))
    .map((e) => ({ name: e.name, path: path.join(abs, e.name) }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
    .slice(0, 2000);
  const parent = path.dirname(abs);
  return { path: abs, parent: parent === abs ? '' : parent, dirs, sep: path.sep };
}

module.exports = { listDirs };
