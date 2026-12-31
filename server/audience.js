'use strict';
// Who a movie or show is for: a "kids" suggestion (and the reason for it) from its US rating, TMDB genres and,
// when TMDB knows nothing about it, the provider's own category name. Only a suggestion: the user has the last word.
const { certLevel } = require('./curate');

const GENRE = { animation: 16, family: 10751, kids: 10762 };
const KIDS_CAT = /\b(?:kids?|children'?s?|toddlers?|preschool|junior|nick ?jr)\b/i;
const CARTOON_CAT = /\bcartoons?\b/i;      // weaker: these categories also hold cartoons for adults
const MADE_FOR = { 'TV-Y': 'made for young children', 'TV-Y7': 'made for kids 7 and up', 'TV-Y7-FV': 'made for kids 7 and up' };
const FOR = ['for all ages', 'parental guidance suggested', 'for teens and up', 'for adults'];

// kind: movies | series · cert: US rating · genres: TMDB genre ids · cat: provider category name
function audienceOf({ kind = 'movies', cert = '', genres = [], cat = '', adult = false } = {}) {
  const rating = String(cert || '').trim().toUpperCase(), level = certLevel(rating);
  const has = (g) => (genres || []).includes(GENRE[g]);
  const kidsCat = KIDS_CAT.test(cat), cartoonCat = CARTOON_CAT.test(cat);
  let kids;
  if (adult || level >= 2) kids = false;
  else if (rating in MADE_FOR) kids = true;
  else if (level === 0) kids = has('kids') || has('family') || has('animation') || kidsCat || cartoonCat;
  // TV-PG "family" shows are mostly sitcoms (The Simpsons is one), so a show has to be a kids show outright.
  else if (level === 1) kids = has('kids') || kidsCat || (kind !== 'series' && has('family'));
  else kids = has('kids') || (has('family') && has('animation')) || kidsCat || (cartoonCat && !(genres || []).length);
  const why = [];
  if (level !== null) why.push(`rated ${rating}, ${MADE_FOR[rating] || FOR[level]}`);
  const g = [has('kids') && 'kids', has('family') && 'family', has('animation') && 'animation'].filter(Boolean);
  if (g.length) why.push(g.join(' / '));
  if ((kidsCat || cartoonCat) && (kids || !why.length)) why.push(`in your provider’s “${cat}” category`);
  const reason = why.join(' · ');
  return { kids, rating: level === null ? '' : rating, reason: reason ? reason[0].toUpperCase() + reason.slice(1) : '' };
}

module.exports = { audienceOf };
