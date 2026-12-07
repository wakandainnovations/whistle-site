// TMDB details for the film pages: cast and director, streaming platforms in India (TMDB's JustWatch
// data) and the Indian digital (OTT) release date. Used by sync-aura.mjs.
//
// Needs TMDB_API_KEY in .env: a v3 API key or a v4 read access token (both work). Without it every
// lookup returns null and the sync keeps what the film files already say.
//
// Answers are cached in scripts/.tmdb-cache.json so the 10-minute sync doesn't ask TMDB 120 times each
// run: a film near its release (when OTT news moves) is re-read every 6 hours, any other film once a day.

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CACHE_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '.tmdb-cache.json');
const KEY = process.env.TMDB_API_KEY?.trim() || null;
const HOUR = 3600_000;

// TMDB's provider names -> the names the site uses (src/lib/watch.ts PLATFORMS)
const PROVIDER_NAMES = [
  [/^netflix/i, 'Netflix'],
  [/amazon prime|prime video/i, 'Prime Video'],
  [/hotstar|jio ?cinema/i, 'JioHotstar'],
  [/^zee ?5/i, 'ZEE5'],
  [/^sony ?liv/i, 'SonyLIV'],
  [/^sun ?nxt/i, 'Sun NXT'],
  [/^aha/i, 'aha'],
];
const platformName = (tmdbName) => PROVIDER_NAMES.find(([re]) => re.test(tmdbName))?.[1] ?? tmdbName;

let cache = null;
let dirty = false;

export const tmdbEnabled = () => !!KEY;

async function loadCache() {
  if (cache) return cache;
  try {
    cache = JSON.parse(await readFile(CACHE_FILE, 'utf8'));
  } catch {
    cache = {};
  }
  return cache;
}

export async function saveTmdbCache() {
  if (cache && dirty) await writeFile(CACHE_FILE, `${JSON.stringify(cache)}\n`);
  dirty = false;
}

async function get(url) {
  const bearer = KEY.startsWith('eyJ'); // v4 read access tokens are JWTs
  const u = new URL(`https://api.themoviedb.org/3${url}`);
  if (!bearer) u.searchParams.set('api_key', KEY);
  const res = await fetch(u, { headers: bearer ? { Authorization: `Bearer ${KEY}` } : {}, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`TMDB ${res.status} for ${url}`);
  return res.json();
}

// Indian release dates of one type (3 theatrical, 4 digital), earliest first
const inDates = (m, type) =>
  (m.release_dates?.results?.find((r) => r.iso_3166_1 === 'IN')?.release_dates ?? [])
    .filter((d) => d.type === type && d.release_date)
    .map((d) => d.release_date.slice(0, 10))
    .sort();

function parse(m) {
  const flat = m['watch/providers']?.results?.IN?.flatrate ?? [];
  const watch = [...new Set(flat.sort((a, b) => (a.display_priority ?? 99) - (b.display_priority ?? 99)).map((p) => platformName(p.provider_name)))];
  return {
    cast: (m.credits?.cast ?? []).sort((a, b) => a.order - b.order).slice(0, 6).map((c) => c.name),
    director: (m.credits?.crew ?? []).filter((c) => c.job === 'Director').map((c) => c.name).join(', ') || null,
    watch, // streaming (subscription) in India right now
    digitalDate: inDates(m, 4)[0] ?? null, // India digital release, i.e. the OTT date
  };
}

/**
 * Details for one TMDB movie, or null (no key, no id, or TMDB failed: the caller keeps its old values).
 * releaseDate decides how often it is re-read.
 */
export async function tmdbDetails(tmdbId, releaseDate, warnings) {
  if (!KEY || !tmdbId) return null;
  const c = await loadCache();
  const hit = c[tmdbId];
  const nearRelease = releaseDate && Math.abs(Date.now() - Date.parse(`${releaseDate}T00:00:00Z`)) < 75 * 24 * HOUR;
  const maxAge = (nearRelease ? 6 : 24) * HOUR;
  if (hit && Date.now() - hit.at < maxAge) return hit.data;
  try {
    const m = await get(`/movie/${tmdbId}?append_to_response=credits,release_dates,watch/providers`);
    const data = { ...parse(m), checkedOn: new Date().toISOString().slice(0, 10) };
    c[tmdbId] = { at: Date.now(), data };
    dirty = true;
    return data;
  } catch (e) {
    warnings.push(`tmdb: ${e.message}`);
    return hit?.data ?? null; // a stale answer beats none
  }
}
