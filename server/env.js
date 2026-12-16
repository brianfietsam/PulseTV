'use strict';
// Environment settings are named PRIMETV_* (PRIMETV_DATA, PRIMETV_WEBSITE, ...). Before the app was
// renamed PrimeTV (2.7.0) they were PULSETV_*, and before 2.4.0 LUXXETV_*: those still work, so
// existing services, scripts and CI variables keep running. When several are set, PRIMETV_ wins,
// then PULSETV_. Required first by every module that reads one.
for (const old of ['PULSETV_', 'LUXXETV_']) {
  for (const key of Object.keys(process.env)) {
    if (!key.startsWith(old)) continue;
    const name = 'PRIMETV_' + key.slice(old.length);
    if (process.env[name] === undefined) process.env[name] = process.env[key];
  }
}
module.exports = {};
