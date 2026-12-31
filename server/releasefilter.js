'use strict';
// Which upcoming and just-released movies the release lists show. The library's mainstream filter counts TMDB votes,
// which a movie that is not out yet does not have, and TMDB has no distributor or "indie" field. What it does have
// before release: the production companies, the countries, the language, sometimes a budget, and the franchise.
const { metaRegion, regionAllowed } = require('./curate');

const RELEASE_FILTERS = ['studios', 'known', 'all'];

const key = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[^a-z0-9]+/g, ' ').trim();
const set = (names) => new Set(names.map(key));
// Whole names, not words: "Sony Pictures Classics" (art house) and "Warner Bros. Film Productions Germany" are not the big studios.
const BIG = set(['Walt Disney Pictures', 'Walt Disney Animation Studios', 'Walt Disney Studios', 'Disney', 'Disneynature', 'Pixar', 'Pixar Animation Studios',
  'Marvel Studios', 'Marvel Entertainment', 'Lucasfilm', 'Lucasfilm Ltd.', '20th Century Studios', '20th Century Fox', '20th Century Animation',
  'Warner Bros.', 'Warner Bros. Pictures', 'Warner Bros. Animation', 'Warner Bros. Pictures Animation', 'New Line Cinema', 'DC Studios', 'DC Films',
  'Universal Pictures', 'Illumination', 'Illumination Entertainment', 'DreamWorks Animation', 'DreamWorks Pictures',
  'Paramount', 'Paramount Pictures', 'Paramount Animation', 'Paramount Players', 'Nickelodeon Movies',
  'Columbia Pictures', 'TriStar Pictures', 'Screen Gems', 'Sony Pictures', 'Sony Pictures Animation', 'Sony Pictures Entertainment', 'Marvel Animation',
  'Metro-Goldwyn-Mayer', 'MGM', 'Amazon MGM Studios', 'Amazon Studios', 'Netflix', 'Netflix Animation Studios', 'Netflix Studios',
  'Apple Studios', 'Apple Original Films',
  'Skydance', 'Skydance Media', 'Skydance Animation', 'Skydance Sports',   // owns Paramount
  // Producers whose movies a big studio releases, but TMDB credits no studio before release (seen Dec 2026: River, Remain).
  'Blumhouse Atomic', 'Blinding Edge Pictures']);
// Smaller companies whose movies still open across the US.
const MID = set(['Lionsgate', 'Lionsgate Films', 'Lionsgate Studios', 'Summit Entertainment', 'A24', 'Focus Features', 'Searchlight Pictures', 'Fox Searchlight Pictures',
  'Legendary Pictures', 'Legendary Entertainment', 'Blumhouse Productions', 'Atomic Monster', 'STXfilms', 'Miramax', 'Neon', 'NEON',
  'Bad Robot', 'Amblin Entertainment', 'Plan B Entertainment', '87Eleven', '87Eleven Productions', '87Eleven Entertainment', '87North Productions',
  'Black Bear', 'Black Bear Pictures', 'Angel Studios', 'Angel', 'Orion Pictures', 'Millennium Media', 'Village Roadshow Pictures', 'Temple Hill Entertainment']);

const VOTES = { studios: 3000, known: 300 };
const BUDGET = { studios: 50e6, known: 20e6 };

function studioTier(names) {
  const keys = (names || []).map(key);
  if (keys.some((k) => BIG.has(k))) return 'big';
  return keys.some((k) => MID.has(k)) ? 'mid' : '';
}

// f: facts from Tmdb.releaseDates, or null when the lookup failed (never a reason to hide a movie).
function releaseAllowed(f, mode, region) {
  if (mode === 'all' || !f || !f.studios) return true;
  const tier = studioTier(f.studios);
  // A big studio's English-language movie counts as made for the US wherever it was shot (UK productions especially).
  if (!(tier === 'big' && f.lang === 'en') && !regionAllowed(metaRegion(f), region)) return false;
  if (region !== 'all' && f.lang && f.lang !== 'en') return false;
  if (tier === 'big' || f.votes >= VOTES[mode] || f.budget >= BUDGET[mode]) return true;
  // A sequel or franchise movie from a smaller studio (The Hunger Games), or with a real budget (Angry Birds), is as well known as the big ones.
  return tier === 'mid' ? mode === 'known' || !!f.franchise : !!f.franchise && f.budget >= BUDGET.known;
}

module.exports = { RELEASE_FILTERS, releaseAllowed, studioTier };
