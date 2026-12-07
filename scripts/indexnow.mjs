// Tells search engines (Bing, Yandex, Seznam, Naver... via IndexNow) which pages changed, so a new film's
// review page is crawled within hours of release instead of days. Google doesn't use IndexNow; it reads
// the sitemap (submit it once in Search Console).
//
// Runs after each build (scripts/sync-scheduled.sh). For every URL in dist/sitemap.xml it hashes the page's
// <main> (not the header menus, which change with every featured film) and sends the URLs whose content
// changed, at most once every 6 hours per URL, plus any new ones. State: scripts/.indexnow-state.json.
//
// Needs INDEXNOW_KEY in .env, with the same key served at /<key>.txt (public/<key>.txt).
// `node scripts/indexnow.mjs --dry` lists what would be sent without sending.

import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const STATE = path.join(ROOT, 'scripts/.indexnow-state.json');
const KEY = process.env.INDEXNOW_KEY?.trim();
const RESEND_AFTER_MS = 6 * 3600_000;
const dry = process.argv.includes('--dry');

if (!KEY) {
  console.log('indexnow: no INDEXNOW_KEY, skipped');
  process.exit(0);
}
if (!existsSync(path.join(ROOT, 'public', `${KEY}.txt`))) {
  console.log(`indexnow: public/${KEY}.txt is missing, skipped`);
  process.exit(0);
}

const sitemap = await readFile(path.join(DIST, 'sitemap.xml'), 'utf8');
const urls = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].replace(/&amp;/g, '&'));
if (!urls.length) {
  console.log('indexnow: no URLs in dist/sitemap.xml, skipped');
  process.exit(0);
}
const host = new URL(urls[0]).host;

// the built file for a URL: / -> dist/index.html, /films/x -> dist/films/x/index.html
const fileFor = (u) => {
  const p = decodeURIComponent(new URL(u).pathname).replace(/\/+$/, '');
  return path.join(DIST, p, 'index.html');
};
const mainHash = async (u) => {
  try {
    const html = await readFile(fileFor(u), 'utf8');
    const main = html.match(/<main[\s\S]*<\/main>/)?.[0] ?? html;
    return crypto.createHash('sha1').update(main).digest('hex');
  } catch {
    return null;
  }
};

let state = {};
try { state = JSON.parse(await readFile(STATE, 'utf8')); } catch {}
const now = Date.now();
const send = [];
const next = {};
for (const u of urls) {
  const hash = await mainHash(u);
  const prev = state[u];
  next[u] = prev ?? { hash: null, sentAt: 0 };
  if (!hash) continue;
  const changed = !prev || prev.hash !== hash;
  if (changed && now - (prev?.sentAt ?? 0) >= RESEND_AFTER_MS) {
    send.push(u);
    next[u] = { hash, sentAt: now };
  }
}

if (!send.length) {
  console.log('indexnow: nothing changed');
} else if (dry) {
  console.log(`indexnow (dry run): would send ${send.length} URL(s):\n  ${send.join('\n  ')}`);
} else {
  const res = await fetch('https://api.indexnow.org/indexnow', {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ host, key: KEY, keyLocation: `https://${host}/${KEY}.txt`, urlList: send.slice(0, 10000) }),
    signal: AbortSignal.timeout(20_000),
  }).catch((e) => ({ ok: false, status: e.message }));
  // 200 = received, 202 = received and the key is still being checked
  if (res.ok) {
    console.log(`indexnow: sent ${send.length} URL(s) (HTTP ${res.status})`);
    await writeFile(STATE, `${JSON.stringify(next, null, 1)}\n`);
  } else {
    console.log(`indexnow: failed (HTTP ${res.status}); will retry next run`);
  }
}
