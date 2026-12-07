'use strict';
// Connects a custom domain to the PulseTV web app on Firebase Hosting (run by the
// "Connect custom domain" workflow, or locally):
//
//   SERVICE_ACCOUNT_JSON="$(cat key.json)" PROJECT=<firebase project> DOMAIN=example.com [WWW=1] node scripts/firebase-domain.js
//   (or ACCESS_TOKEN=<an OAuth access token> in place of SERVICE_ACCOUNT_JSON)
//
//   1. adds DOMAIN to the project's default Hosting site (and www.DOMAIN as a redirect to it)
//   2. adds them to Firebase Authentication's authorized domains, so Google sign-in works there
//   3. prints the DNS records Firebase wants and the domain's state; writes them to domain-status.json
//
// Safe to run again: existing domains are left as they are, so a second run just reports progress
// (ownership check, then the TLS certificate, which Firebase issues once DNS points at it).
const fs = require('fs');
const crypto = require('crypto');

let TOKEN = process.env.ACCESS_TOKEN;
const PROJECT = process.env.PROJECT;
const DOMAIN = String(process.env.DOMAIN || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
const WWW = process.env.WWW !== '0' && !DOMAIN.startsWith('www.');
const HOSTING = process.env.HOSTING_API || 'https://firebasehosting.googleapis.com/v1beta1';   // overridable for tests
const IDT = process.env.IDENTITY_ADMIN_API || 'https://identitytoolkit.googleapis.com/admin/v2';

if ((!TOKEN && !process.env.SERVICE_ACCOUNT_JSON) || !PROJECT || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(DOMAIN)) {
  console.error('Set SERVICE_ACCOUNT_JSON (or ACCESS_TOKEN), PROJECT and DOMAIN (a bare host name such as example.com)');
  process.exit(1);
}

// An access token straight from the service-account key (OAuth JWT bearer grant). Unlike token
// minting through IAM Credentials, this needs no extra API enabled on the project.
async function tokenFromKey(json) {
  const key = JSON.parse(json);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const aud = key.token_uri || 'https://oauth2.googleapis.com/token';
  const head = b64({ alg: 'RS256', typ: 'JWT', kid: key.private_key_id });
  const claims = b64({ iss: key.client_email, aud, iat: now, exp: now + 3600,
    scope: 'https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/firebase' });
  const sig = crypto.createSign('RSA-SHA256').update(`${head}.${claims}`).sign(key.private_key).toString('base64url');
  const r = await fetch(aud, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${claims}.${sig}` }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`service account sign-in failed: HTTP ${r.status} ${j.error_description || j.error || ''}`);
  return j.access_token;
}

async function api(method, url, body) {
  const r = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json', 'X-Goog-User-Project': PROJECT },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let j = {};
  try { j = text ? JSON.parse(text) : {}; } catch { j = { raw: text }; }
  if (!r.ok) throw Object.assign(new Error(`${method} ${url.replace(/\?.*/, '')}: HTTP ${r.status} ${(j.error && j.error.message) || text.slice(0, 300)}`), { status: r.status });
  return j;
}

async function defaultSite() {
  const j = await api('GET', `${HOSTING}/projects/${PROJECT}/sites`);
  const sites = j.sites || [];
  const site = sites.find((s) => s.type === 'DEFAULT_SITE') || sites[0];
  if (!site) throw new Error(`Firebase project ${PROJECT} has no Hosting site`);
  return site.name.split('/').pop();
}

async function ensureDomain(site, domain, redirectTarget) {
  const base = `${HOSTING}/projects/${PROJECT}/sites/${site}/customDomains`;
  try {
    return await api('GET', `${base}/${domain}`);
  } catch (e) {
    if (e.status !== 404) throw e;
  }
  console.log(`adding ${domain} to Hosting site ${site}${redirectTarget ? ` (redirects to ${redirectTarget})` : ''}`);
  await api('POST', `${base}?customDomainId=${encodeURIComponent(domain)}`, redirectTarget ? { redirectTarget } : {});
  // Creating is a long-running operation; the domain resource is readable right away.
  for (let i = 0; i < 10; i++) {
    try { return await api('GET', `${base}/${domain}`); } catch (e) { if (e.status !== 404) throw e; }
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error(`${domain} was added but cannot be read back yet; run again in a minute`);
}

async function authorize(domains) {
  const cfg = await api('GET', `${IDT}/projects/${PROJECT}/config`);
  const have = cfg.authorizedDomains || [];
  const add = domains.filter((d) => !have.includes(d));
  if (!add.length) { console.log(`sign-in already allowed on ${domains.join(', ')}`); return have; }
  const next = [...have, ...add];
  await api('PATCH', `${IDT}/projects/${PROJECT}/config?updateMask=authorizedDomains`, { authorizedDomains: next });
  console.log(`sign-in allowed on ${add.join(', ')}`);
  return next;
}

// The records Firebase wants: { name, type, value } with the action Firebase asks for.
function records(cd) {
  const out = [];
  const add = (set, why) => {
    for (const d of (set && set.desired) || []) {
      for (const r of d.records || []) out.push({ name: d.domainName, type: r.type, value: r.rdata, action: r.requiredAction || 'ADD', why });
    }
  };
  add(cd.requiredDnsUpdates, 'serve the site');
  const cert = cd.cert || {};
  if (cert.verification && cert.verification.dns) add(cert.verification.dns, 'TLS certificate');
  return out;
}

(async () => {
  if (!TOKEN) TOKEN = await tokenFromKey(process.env.SERVICE_ACCOUNT_JSON);
  const site = await defaultSite();
  const status = { project: PROJECT, site, domains: [] };
  const names = WWW ? [DOMAIN, `www.${DOMAIN}`] : [DOMAIN];
  for (const name of names) {
    const cd = await ensureDomain(site, name, name === DOMAIN ? null : DOMAIN);
    const cert = cd.cert || {};
    const entry = {
      domain: name, redirectTarget: cd.redirectTarget || null,
      hostState: cd.hostState || '', ownershipState: cd.ownershipState || '', certState: cert.state || '',
      issues: (cd.issues || []).map((i) => i.message || JSON.stringify(i)),
      records: records(cd),
    };
    status.domains.push(entry);
  }
  status.authorizedDomains = await authorize(names);
  fs.writeFileSync('domain-status.json', JSON.stringify(status, null, 2));
  console.log('DOMAIN-STATUS-BEGIN');
  console.log(JSON.stringify(status, null, 2));
  console.log('DOMAIN-STATUS-END');
  for (const d of status.domains) {
    console.log(`\n${d.domain}: host ${d.hostState || '?'}, ownership ${d.ownershipState || '?'}, certificate ${d.certState || '?'}`);
    for (const r of d.records) console.log(`  ${r.action.padEnd(6)} ${r.name} ${r.type} ${r.value}   (${r.why})`);
  }
  const live = status.domains.every((d) => d.hostState === 'HOST_ACTIVE' && d.certState === 'CERT_ACTIVE');
  console.log(live ? '\nAll domains are live.' : '\nNot live yet: point DNS at the records above (DNS only, not proxied), then run again to check.');
})().catch((e) => { console.error(e.message || e); process.exit(1); });
