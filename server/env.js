'use strict';
// Environment settings are named PULSETV_* (PULSETV_DATA, PULSETV_WEBSITE, ...). Before the app was
// renamed they were LUXXETV_*: those still work, so existing services, scripts and CI variables keep
// running. A PULSETV_ value wins when both are set. Required first by every module that reads one.
for (const key of Object.keys(process.env)) {
  if (!key.startsWith('LUXXETV_')) continue;
  const name = 'PULSETV_' + key.slice('LUXXETV_'.length);
  if (process.env[name] === undefined) process.env[name] = process.env[key];
}
module.exports = {};
