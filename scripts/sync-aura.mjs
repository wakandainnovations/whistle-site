// Pulls every movie in the aura database from AuraService and writes one film file per movie to
// src/data/films/, plus its poster to public/posters/. Run it before `npm run build`:
//
//   npm run sync                    # every movie
//   npm run sync -- --only gd-naidu # one film (by page address)
//
// Needs AuraService running and an admin login (admins can read every owner's movies). Put these in
// .env (never committed):
//
//   AURA_USERNAME=...
//   AURA_PASSWORD=...
//   AURA_BASE_URL=http://localhost:8080   (optional, this is the default)
//   AURA_DB=aura                          (optional) psql database with `mentions`, for the screened counts
//
// What comes from where (the same endpoints aura-radix's New UI panels use):
//   Whistle %                    psql `mentions` + view mention_signals (scripts/sql/mention-signals.sql): positive /
//                                neutral / negative counts of genuine viewer posts only, each copied caption once
//                                (screenedCounts); the site works out the score from them (src/lib/score.ts)
//   "5x more cheers"             /dashboard/{id}/stats/avg          netSentimentScore (positive ÷ negative)
//   Trailer and clip views       /dashboard/{id}/awareness
//   Different people posted      /dashboard/{id}/reach-direct
//   When people were talking     /dashboard/sentiment-over-time-range, one total per day over a year that ends
//                                today, or 300 days after release for older films
//   Archived posts               AuraDataCopierService deletes posts older than 28 days after folding them into
//                                mention_daily_archive / mention_caption_archive / collected_post_archive (its
//                                PostRetention). Every count above that comes from posts (Whistle %, daily
//                                totals, sentiment totals, posts collected) adds those archived counts back, so a
//                                film keeps its score and trend after its posts are gone. The panels below
//                                (topics, regions, accounts, post types, aspects), reach and views add back
//                                mention_breakdown_archive / mention_views_archive / mention_author_archive the
//                                same way; if those can't be read, keepPanels() keeps the last values instead.
//   Loudest day                  the busiest day in that same year of daily totals
//   Pre-release / Current      the same screened counts, split at the release day (screenedCounts)
//   Out of every 100 posts       the same screened counts
//   What got people talking      /dashboard/{id}/review-aspect-breakdown   ("Mention Drivers", Volume)
//   Where the noise came from    /dashboard/{id}/audience-pulse            ("Top Regions by Buzz")
//   Who was talking              /dashboard/{id}/content-intent-breakdown  ("Top Drivers")
//   Kind of account (details)    /dashboard/{id}/author-type-breakdown
//   Poster                       /entities/movie/{id}/image
//
// Fields a person curated by hand in an existing film file (title, aka, trailer, backdrop, tmdbId,
// featured, real streaming platforms) are kept. Everything AuraService knows is overwritten.

import { readFile, writeFile, readdir, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmdbDetails, tmdbEnabled, saveTmdbCache } from './tmdb.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILMS_DIR = path.join(ROOT, 'src/data/films');
const POSTERS_DIR = path.join(ROOT, 'public/posters');
const BASE = (process.env.AURA_BASE_URL || 'http://localhost:8080').replace(/\/$/, '');
const LOOKBACK_DAYS = 365; // the loudest day is the busiest day within this window
// The window ends today, or this many days after release for older films, so a film's trend stays on its
// release (not on a year of silence) once it is more than this old.
const AFTER_RELEASE_DAYS = 300;
// sentiment-over-time-range only answers per day for ranges up to 90 days apart (weekly beyond that),
// so the year is fetched in chunks of this many days
const DAILY_CHUNK_DAYS = 91;
const CONCURRENCY = 4;
const AURA_DB = process.env.AURA_DB || 'aura'; // local Postgres holding `mentions`, for the screened counts
const SIGNALS_SQL = path.join(ROOT, 'scripts/sql/mention-signals.sql');
let signalsReady = false; // set once mention_signals is (re)created this run
let archiveReady = false; // AuraDataCopierService's archive tables exist (it creates them on its first run)
let breakdownReady = false; // ...and its breakdown / views / author archives (PostRetention since 2026-12-05)
let awarenessById = null; // awarenessWithArchive(): id -> { views, level }, once per run
const execFileP = promisify(execFile);

const args = process.argv.slice(2);
const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : null;

// ---------- small helpers ----------

const slugify = (name) =>
  name.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
// A movie's page address. A name with no Latin letters or digits (e.g. one in Malayalam script) slugifies
// to "", which would write a hidden src/data/films/.json that the site never loads, so it gets
// film-<entity id> instead. Give it an English name in AuraService for a readable address.
const movieSlug = (movie) => slugify(movie.name ?? '') || `film-${movie.id}`;

// What a poster file really is, from its first bytes. AuraService has served non-images (a macOS
// .DS_Store) from the image endpoint, so the content-type header alone isn't trusted.
function imageExt(buf) {
  const b = (i) => buf[i], str = (i, n) => buf.subarray(i, i + n).toString('latin1');
  if (b(0) === 0xff && b(1) === 0xd8 && b(2) === 0xff) return 'jpg';
  if (str(1, 3) === 'PNG') return 'png';
  if (str(0, 4) === 'GIF8') return 'gif';
  if (str(0, 4) === 'RIFF' && str(8, 4) === 'WEBP') return 'webp';
  if (str(4, 4) === 'ftyp' && /^avi[fs]$/.test(str(8, 4))) return 'avif';
  return null;
}

const isoDay = (d) => d.toISOString().slice(0, 10);
const addDays = (iso, n) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return isoDay(d); };
const today = isoDay(new Date());

const titleCase = (s) => String(s ?? '').replace(/_/g, ' ').trim().replace(/\b\w/g, (c) => c.toUpperCase());
const sentenceCase = (s) => { const t = String(s ?? '').replace(/_/g, ' ').trim(); return t.charAt(0).toUpperCase() + t.slice(1); };
const pct = (n) => Math.max(0, Math.min(100, Math.round(n)));

function formatRuntime(minutes) {
  if (!minutes || minutes <= 0) return null;
  const h = Math.floor(minutes / 60), m = minutes % 60;
  return h > 0 ? `${h}h${m ? ` ${m}m` : ''}` : `${m}m`;
}

// AuraService industry -> homepage tab
const INDUSTRY = { kollywood: 'south', tollywood: 'south', mollywood: 'south', sandalwood: 'south', bollywood: 'hindi', hollywood: 'hollywood' };
const LANGUAGE_INDUSTRY = { hindi: 'hindi', english: 'hollywood' };
const industryFor = (m) =>
  INDUSTRY[(m.industry ?? '').toLowerCase()] ?? LANGUAGE_INDUSTRY[(m.language ?? '').toLowerCase()] ?? 'south';

// Review-aspect categories ("Mention Drivers"), same labels as aura-radix's useMentionsData
const ASPECT_LABELS = {
  music_songs: 'Music / songs', direction: 'Direction', acting_cast_performance: 'Acting / cast performance',
  story: 'Story', screenplay: 'Screenplay', lead_pair: 'Lead pair', runtime: 'Runtime', first_half: 'First half',
  second_half: 'Second half', climax: 'Climax', vfx: 'VFX', other: 'General discussion',
};
// `other` is the classifier's catch-all, not a real driver: only shown when it is most of the talk
const OTHER_DOMINANT_THRESHOLD = 50;

// Content intents ("Top Drivers"), labelled like the existing film files
const INTENT_LABELS = {
  organic_opinion: 'Organic opinion', fan_amplified_promo: 'Fan amplified promo', official_promo: 'Official promo',
  news_press_coverage: 'News press coverage', trade_box_office_update: 'Trade box office update',
  ticket_merch_marketplace: 'Ticket merch marketplace',
};

// Region values come back snake_case ("tamil_nadu"); any international bucket reads as one place
const regionLabel = (r) => (/international|diaspora|overseas|abroad|outside/i.test(r) ? 'International' : titleCase(r));

// ---------- streaming platforms (placeholder) ----------
// AuraService has no streaming data yet. Until it does, released films get a made-up but stable pick of
// platforms that carry films in that language, and the film page labels it as placeholder.
// TODO: replace with the AuraService streaming API once it exists.

// ---------- AuraService client ----------

let token = null;

async function login() {
  const username = process.env.AURA_USERNAME, password = process.env.AURA_PASSWORD;
  if (!username || !password) {
    throw new Error('Set AURA_USERNAME and AURA_PASSWORD in .env (an AuraService admin login).');
  }
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }),
  }).catch((e) => { throw new Error(`Can't reach AuraService at ${BASE} (${e.cause?.code ?? e.message}). Is it running?`); });
  if (!res.ok) throw new Error(`AuraService login failed: HTTP ${res.status}`);
  const body = await res.json();
  if (!body.jwtToken) throw new Error('AuraService login answered without a jwtToken');
  token = body.jwtToken;
}

async function request(pathAndQuery, { raw = false } = {}) {
  const res = await fetch(`${BASE}/api${pathAndQuery}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} for ${pathAndQuery}`);
    err.status = res.status;
    throw err;
  }
  return raw ? res : res.json();
}

/** A failing endpoint leaves that one panel empty rather than failing the whole film. */
async function optional(label, pathAndQuery, warnings) {
  try {
    return await request(pathAndQuery);
  } catch (e) {
    warnings.push(`${label}: ${e.message}`);
    return null;
  }
}

async function pool(items, size, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}

// ---------- shaping AuraService answers into the film file ----------

// Posts the collector gathered for a film: its rows in x_posts, instagram_posts, reddit_posts and
// youtube_comments (Tracked Releases' per-table counts), leaving out youtube_videos. Falls back to the
// release's total when the per-table counts are missing.
const POST_TABLES = ['x', 'instagram', 'reddit', 'youtubeComments'];
function collectedPosts(release) {
  const c = release.collected;
  if (!c || typeof c !== 'object') return release.collectedTotal ?? 0;
  return POST_TABLES.reduce((sum, k) => sum + (Number(c[k]) || 0), 0);
}

function sentimentCounts(platformMentions) {
  const s = { positive: 0, neutral: 0, negative: 0 };
  for (const counts of Object.values(platformMentions ?? {})) {
    s.positive += counts?.POSITIVE ?? 0;
    s.neutral += counts?.NEUTRAL ?? 0;
    s.negative += counts?.NEGATIVE ?? 0;
  }
  return s;
}

const num = (v) => (typeof v === 'number' ? v : typeof v?.total === 'number' ? v.total : 0);

/** The past year of mentions, one total per day, fetched in daily-sized chunks. null if any chunk fails. */
async function fetchDaily(id, start, end, warnings) {
  const chunks = [];
  for (let from = start; from <= end; from = addDays(from, DAILY_CHUNK_DAYS)) {
    const to = addDays(from, DAILY_CHUNK_DAYS - 1) < end ? addDays(from, DAILY_CHUNK_DAYS - 1) : end;
    chunks.push([from, to]);
  }
  const answers = await Promise.all(chunks.map(([from, to]) =>
    optional('mentions over time', `/dashboard/sentiment-over-time-range?startDate=${from}&endDate=${to}&entityIds=${id}`, warnings)));
  if (answers.some((a) => a === null)) return null;
  return answers.flatMap((a) => a?.entities?.[0]?.sentiments ?? []);
}

/**
 * The posts the Whistle is worked out from, counted in psql (database AURA_DB, default aura): the film's rows
 * in `mentions`, leaving out
 *   - promotion: anything view mention_signals marks (scripts/sql/mention-signals.sql): posts the sentiment
 *     analyser flags as promotional, the film's own team, news / box office / ticket posts, Instagram
 *     captions tagging 3+ accounts. The site promises "genuine user review posts" only.
 *   - off-topic: posts the analyser classified as not about the film (excluded_as 'irrelevant'), which a
 *     generic title (Train, Father, Mr. Jack) pulls in by the thousand. Counted in screened.irrelevant, and
 *     left out of screened.all too, since they aren't the film's talk.
 *   - copies: one caption pasted by many accounts (paid meme-page campaigns) counts once.
 * `sentiment` is what is left; `phases` splits it at the release day (post_date is stored in India time, so
 * release day is the Indian calendar day), for the pre-release Whistle and the Current Whistle Score
 * (src/lib/score.ts whistlePhases); `screened` says how many posts there were and how many were left out.
 * null if psql fails.
 */
async function screenedCounts(id, releaseDate, warnings) {
  if (!signalsReady || !Number.isInteger(id)) return null;
  const dated = typeof releaseDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(releaseDate);
  const phase = dated ? `CASE WHEN post_date >= DATE '${releaseDate}' THEN 'post' ELSE 'pre' END` : `'pre'`;
  const sql = `WITH p AS (
      SELECT m.post_date, m.sentiment, s.excluded_as,
        row_number() OVER (PARTITION BY CASE WHEN length(s.caption_key) >= 30 THEN s.caption_key ELSE m.id::text END
                           ORDER BY m.post_date, m.id) AS copy_no
        ${archiveReady ? `, length(s.caption_key) >= 30 AND EXISTS (SELECT 1 FROM mention_caption_archive a
          WHERE a.entity_id = ${id} AND a.caption_key = s.caption_key) AS archived_copy` : ', false AS archived_copy'}
      FROM mention_entities me JOIN mentions m ON m.id = me.mention_id JOIN mention_signals s ON s.mention_id = m.id
      WHERE me.managed_entity_id = ${id})
    SELECT ${phase},
      CASE WHEN excluded_as IS NOT NULL THEN excluded_as WHEN copy_no > 1 OR archived_copy THEN 'copies' ELSE lower(sentiment) END,
      count(*)
    FROM p GROUP BY 1, 2
    ${archiveReady ? `UNION ALL
    SELECT ${phase.replace(/post_date/g, 'day')}, CASE WHEN kind = 'genuine' THEN lower(sentiment) ELSE kind END, sum(posts)
    FROM mention_daily_archive WHERE entity_id = ${id} GROUP BY 1, 2` : ''}`;
  try {
    const { stdout } = await execFileP('psql', ['-d', AURA_DB, '-v', 'ON_ERROR_STOP=1', '-AtF', '|', '-c', sql]);
    const zero = () => ({ positive: 0, neutral: 0, negative: 0 });
    const ph = { pre: zero(), post: zero() };
    const screened = { all: 0, promotional: 0, copies: 0, irrelevant: 0 };
    for (const line of stdout.trim().split('\n').filter(Boolean)) {
      const [when, kind, n] = line.split('|');
      // off-topic posts only matched the title's words: not the film's posts, so not in `all` (talk) either
      if (kind !== 'irrelevant') screened.all += Number(n);
      if (kind in ph[when]) ph[when][kind] += Number(n);
      else if (kind in screened) screened[kind] += Number(n);
    }
    const sentiment = {
      positive: ph.pre.positive + ph.post.positive,
      neutral: ph.pre.neutral + ph.post.neutral,
      negative: ph.pre.negative + ph.post.negative,
    };
    return { sentiment, phases: dated ? ph : null, screened };
  } catch (e) {
    warnings.push(`screened counts: ${e.message.split('\n')[0]}`);
    return null;
  }
}

/**
 * What AuraDataCopierService archived for the film before deleting its old posts: posts per day (every
 * post, like sentiment-over-time-range) and per sentiment (like platform-mentions). Empty when there is no
 * archive; null if psql fails.
 */
async function archivedCounts(id, warnings) {
  const empty = { daily: [], sentiment: { positive: 0, neutral: 0, negative: 0 } };
  if (!archiveReady || !Number.isInteger(id)) return empty;
  const sql = `SELECT day, sentiment, sum(posts) FROM mention_daily_archive WHERE entity_id = ${id} GROUP BY 1, 2`;
  try {
    const { stdout } = await execFileP('psql', ['-d', AURA_DB, '-v', 'ON_ERROR_STOP=1', '-AtF', '|', '-c', sql]);
    const out = { daily: [], sentiment: { positive: 0, neutral: 0, negative: 0 } };
    for (const line of stdout.trim().split('\n').filter(Boolean)) {
      const [day, sentiment, n] = line.split('|');
      out.daily.push({ date: day, total: Number(n) });
      const k = sentiment.toLowerCase();
      if (k in out.sentiment) out.sentiment[k] += Number(n);
    }
    return out;
  } catch (e) {
    warnings.push(`archived counts: ${e.message.split('\n')[0]}`);
    return null;
  }
}

// ---------- the breakdown panels, reach and views, with archived posts added back ----------
// AuraService builds these from posts that are not deleted yet. AuraDataCopierService's PostRetention folds
// every post it deletes into mention_breakdown_archive / mention_views_archive / mention_author_archive, and
// these add them back, with the same rules as AuraService's MentionRepository queries.

async function psqlRows(sql) {
  const { stdout } = await execFileP('psql', ['-d', AURA_DB, '-v', 'ON_ERROR_STOP=1', '-AtF', '|', '-c', sql], { maxBuffer: 64 << 20 });
  return stdout.split('\n').filter(Boolean).map((l) => l.split('|'));
}

/** The film's archived breakdown rows, { dimension: [{ category, sentiment, posts, scoreSum }] }; null if psql fails. */
async function archivedBreakdowns(id, warnings) {
  if (!breakdownReady || !Number.isInteger(id)) return {};
  try {
    const out = {};
    for (const [dimension, category, sentiment, posts, scoreSum] of await psqlRows(
      `SELECT dimension, category, sentiment, posts, score_sum FROM mention_breakdown_archive WHERE entity_id = ${id}`)) {
      (out[dimension] ??= []).push({ category, sentiment, posts: Number(posts), scoreSum: Number(scoreSum) });
    }
    return out;
  } catch (e) {
    warnings.push(`archived breakdowns: ${e.message.split('\n')[0]}`);
    return null;
  }
}

/**
 * Adds archived counts to one of AuraService's count lists (audience-pulse regions, author types, content
 * intents) and works the shares out again. `items` are AuraService's rows, `key` their category field and
 * `countKey` their count field. Left alone (null) when AuraService didn't answer: archive-only counts would
 * look complete while missing every live post.
 */
function addArchived(items, key, countKey, archivedRows) {
  if (!Array.isArray(items)) return items;
  if (!archivedRows?.length) return items;
  const counts = new Map(items.map((i) => [i[key], Number(i[countKey]) || 0]));
  for (const r of archivedRows) counts.set(r.category, (counts.get(r.category) ?? 0) + r.posts);
  const total = [...counts.values()].reduce((s, n) => s + n, 0);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])
    .map(([k, n]) => ({ [key]: k, [countKey]: n, sharePct: total > 0 ? (n / total) * 100 : 0 }));
}

/** The film's live posts per review aspect and sentiment (for the majority sentiment), "ASPECT" -> { SENTIMENT: n }. */
async function liveAspectSentiments(id) {
  const out = new Map();
  for (const [category, sentiment, n] of await psqlRows(
    `SELECT m.review_aspect_category, coalesce(m.sentiment, ''), count(*) FROM mentions m
     JOIN mention_entities me ON me.mention_id = m.id
     WHERE me.managed_entity_id = ${id} AND m.review_aspect_category IS NOT NULL GROUP BY 1, 2`)) {
    out.set(category, { ...(out.get(category) ?? {}), [sentiment]: Number(n) });
  }
  return out;
}

/**
 * review-aspect-breakdown with archived posts added: posts, average sentiment score, share, and the majority
 * sentiment (MODE() over every post, ties going to the first sentiment alphabetically, as Postgres does).
 */
async function aspectsWithArchive(id, breakdown, archivedRows, warnings) {
  if (!breakdown || !archivedRows?.length) return breakdown;
  try {
    const live = await liveAspectSentiments(id);
    const byCat = new Map();
    for (const a of breakdown.aspects ?? []) {
      byCat.set(a.category.toUpperCase(), { posts: a.totalPosts, scoreSum: (a.averageSentimentScore ?? 0) * a.totalPosts, moods: { ...(live.get(a.category.toUpperCase()) ?? {}) } });
    }
    for (const r of archivedRows) {
      const c = byCat.get(r.category) ?? { posts: 0, scoreSum: 0, moods: {} };
      c.posts += r.posts;
      c.scoreSum += r.scoreSum;
      if (r.sentiment) c.moods[r.sentiment] = (c.moods[r.sentiment] ?? 0) + r.posts;
      byCat.set(r.category, c);
    }
    const total = [...byCat.values()].reduce((s, c) => s + c.posts, 0);
    const aspects = [...byCat.entries()].map(([cat, c]) => {
      const moods = Object.entries(c.moods).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      return {
        category: cat.toLowerCase(),
        totalPosts: c.posts,
        averageSentimentScore: c.posts > 0 ? c.scoreSum / c.posts : null,
        sharePct: total > 0 ? (c.posts / total) * 100 : 0,
        majoritySentiment: moods[0]?.[0]?.toLowerCase() ?? null,
      };
    }).sort((a, b) => b.totalPosts - a.totalPosts);
    return { ...breakdown, aspects, totalClassifiedPosts: total };
  } catch (e) {
    warnings.push(`aspects with archive: ${e.message.split('\n')[0]}`);
    return breakdown;
  }
}

const RAW = [['X', 'x_posts'], ['YOUTUBE', 'youtube_comments'], ['REDDIT', 'reddit_posts'], ['INSTAGRAM', 'instagram_posts']];

/** reach-direct (different people who posted, matched by entity_keywords) over live and archived posts; null if psql fails. */
async function reachWithArchive(id, warnings) {
  if (!breakdownReady || !Number.isInteger(id)) return null;
  const live = RAW.map(([, t]) => `SELECT r.author FROM ${t} r JOIN entity_keywords ek ON lower(r.keyword) = lower(ek.keyword)
    WHERE ek.entity_id = ${id} AND r.author_type IS DISTINCT FROM 'irrelevant'`).join(' UNION ALL ');
  try {
    const [[n]] = await psqlRows(`SELECT count(DISTINCT author) FROM (${live}
      UNION ALL SELECT author FROM mention_author_archive WHERE entity_id = ${id}) a`);
    return Number(n);
  } catch (e) {
    warnings.push(`reach with archive: ${e.message.split('\n')[0]}`);
    return null;
  }
}

/**
 * AuraService's awareness for every movie at once, over live and archived posts: total views
 * (findTotalViewsForEntities: X views, Instagram views or likes + comments, the biggest size of each subreddit,
 * the views of each YouTube video commented on) and the level, ranked among the same owner's movies (every
 * movie when it has no owner) by min-max rank: High from 2/3, Medium from 1/3. Map id -> { views, level };
 * null if psql fails.
 */
async function awarenessWithArchive() {
  if (!breakdownReady) return null;
  const joined = (platform, table) => `FROM ${table} r JOIN mentions m ON m.post_id = r.id AND m.platform = '${platform}'
    JOIN mention_entities me ON me.mention_id = m.id WHERE r.author_type IS DISTINCT FROM 'irrelevant'`;
  const sql = `WITH v AS (
      SELECT me.managed_entity_id AS e, coalesce(r.views_count, 0)::bigint AS views ${joined('X', 'x_posts')}
      UNION ALL SELECT me.managed_entity_id, COALESCE(NULLIF(r.views, 0), COALESCE(r.like_count, 0) + COALESCE(r.comments_count, 0)) ${joined('INSTAGRAM', 'instagram_posts')}
      UNION ALL SELECT entity_id, views FROM mention_views_archive WHERE platform IN ('X', 'INSTAGRAM')
      UNION ALL SELECT e, max(subs) FROM (
        SELECT me.managed_entity_id AS e, coalesce(r.community_name, '') AS k, r.subreddit_subscribers AS subs ${joined('REDDIT', 'reddit_posts')}
        UNION ALL SELECT entity_id, source_key, views FROM mention_views_archive WHERE platform = 'REDDIT') s GROUP BY e, k
      UNION ALL SELECT ev.e, yv.view_count FROM (
        SELECT me.managed_entity_id AS e, r.video_id ${joined('YOUTUBE', 'youtube_comments')}
        UNION SELECT entity_id, source_key FROM mention_views_archive WHERE platform = 'YOUTUBE') ev
        JOIN (SELECT video_id, max(view_count) AS view_count FROM youtube_videos GROUP BY video_id) yv ON yv.video_id = ev.video_id)
    SELECT me.id, coalesce(me.owner_id::text, ''), coalesce((SELECT sum(views) FROM v WHERE v.e = me.id), 0)
    FROM managed_entities me WHERE me.type = 'MOVIE'`;
  const rows = (await psqlRows(sql)).map(([id, owner, views]) => ({ id: Number(id), owner, views: Number(views) }));
  const out = new Map();
  for (const r of rows) {
    const set = r.owner ? rows.filter((x) => x.owner === r.owner) : rows;
    let level = 'Medium';
    if (set.length >= 2) {
      const position = set.filter((x) => x.views < r.views).length / (set.length - 1);
      level = position >= 2 / 3 ? 'High' : position >= 1 / 3 ? 'Medium' : 'Low';
    }
    out.set(r.id, { views: r.views, level });
  }
  return out;
}

/** One total per day, trimmed to the days that had any talk. */
function dailyMentions(items) {
  const byDay = new Map();
  for (const item of items ?? []) {
    const day = String(item?.date ?? '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue; // skip anything not bucketed per day
    const total = item.total != null ? num(item.total) : num(item.positive) + num(item.neutral) + num(item.negative);
    byDay.set(day, (byDay.get(day) ?? 0) + total);
  }
  const days = [...byDay.entries()].filter(([, v]) => v > 0).map(([d]) => d).sort();
  if (days.length === 0) return null;
  const start = days[0], end = days[days.length - 1];
  const daily = [];
  for (let d = start; d <= end; d = addDays(d, 1)) daily.push(byDay.get(d) ?? 0);
  // a one-day series can't be drawn as a line: give it a quiet day either side
  if (daily.length === 1) return { start: addDays(start, -1), end: addDays(end, 1), daily: [0, daily[0], 0] };
  return { start, end, daily };
}

function regions(pulse) {
  const known = (pulse?.regions ?? []).filter((r) => r.region && r.region.toLowerCase() !== 'unknown');
  const knownTotal = known.reduce((s, r) => s + (r.sharePct ?? 0), 0);
  // merge rows that land on the same label (e.g. several international buckets)
  const merged = new Map();
  for (const r of known) {
    const label = regionLabel(r.region);
    merged.set(label, (merged.get(label) ?? 0) + (knownTotal > 0 ? (r.sharePct / knownTotal) * 100 : 0));
  }
  const top = [...merged.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => [k, pct(v)]);
  const all = new Map();
  for (const r of pulse?.regions ?? []) {
    if (!r.region) continue;
    const label = r.region.toLowerCase() === 'unknown' ? 'Unknown' : regionLabel(r.region);
    all.set(label, (all.get(label) ?? 0) + (r.sharePct ?? 0));
  }
  const where = [...all.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, pct(v)]).filter(([, v]) => v > 0);
  return { top: top.filter(([, v]) => v > 0), where };
}

function topics(aspectBreakdown) {
  const aspects = aspectBreakdown?.aspects ?? [];
  const other = aspects.find((a) => a.category === 'other');
  const otherDominates = (other?.sharePct ?? 0) > OTHER_DOMINANT_THRESHOLD;
  return aspects
    .filter((a) => a.category && (a.category !== 'other' || otherDominates))
    .sort((a, b) => (b.sharePct ?? 0) - (a.sharePct ?? 0))
    .slice(0, 6)
    .map((a) => [ASPECT_LABELS[a.category] ?? sentenceCase(a.category), pct(a.sharePct ?? 0)])
    .filter(([, v]) => v > 0);
}

// How people felt about each aspect, so the page can say what they liked or complained about.
// `other` is the classifier's catch-all, so it never counts as an aspect here.
function aspectMoods(aspectBreakdown) {
  return (aspectBreakdown?.aspects ?? [])
    .filter((a) => a.category && a.category !== 'other' && a.totalPosts > 0 && ['positive', 'neutral', 'negative'].includes(a.majoritySentiment))
    .sort((a, b) => b.totalPosts - a.totalPosts)
    .map((a) => ({
      label: ASPECT_LABELS[a.category] ?? sentenceCase(a.category),
      posts: a.totalPosts,
      score: Math.round(a.averageSentimentScore ?? 0),
      mood: a.majoritySentiment,
    }));
}

const intents = (b) =>
  (b?.intents ?? []).filter((i) => i.contentIntent).sort((a, b) => b.sharePct - a.sharePct).slice(0, 6)
    .map((i) => [INTENT_LABELS[i.contentIntent] ?? sentenceCase(i.contentIntent), pct(i.sharePct)])
    .filter(([, v]) => v > 0);

// "general" and "unknown" are the classifier failing to decide, not a kind of account
const authorTypes = (b) =>
  (b?.authorTypes ?? []).filter((a) => a.authorType && !['general', 'unknown'].includes(a.authorType)).sort((a, b) => b.sharePct - a.sharePct).slice(0, 6)
    .map((a) => [sentenceCase(a.authorType), pct(a.sharePct)])
    .filter(([, v]) => v > 0);

/**
 * Safety net for the panels that are built from posts: once AuraDataCopierService deletes a film's old posts,
 * AuraService (and, if it can't be read, the archive) can answer with less than the film file already shows.
 * A list that comes back empty keeps the last one, and reach or views that come back smaller keep the
 * last number, so a page never goes blank because its posts were deleted. `complete` names the panels that
 * were built from AuraService plus the archive, which are whole and used as they are. Changes `report` in place.
 */
function keepPanels(report, old, warnings, complete = {}) {
  if (!old) return;
  const kept = [];
  const list = (fresh, prev, name) => {
    if (complete[name.replace('audience.', '')]) return fresh;
    if (Array.isArray(fresh) && fresh.length === 0 && Array.isArray(prev) && prev.length > 0) { kept.push(name); return prev; }
    return fresh;
  };
  report.regions = list(report.regions, old.regions, 'regions');
  for (const k of ['where', 'who', 'postType', 'topics']) {
    report.audience[k] = list(report.audience[k], old.audience?.[k], `audience.${k}`);
  }
  report.aspects = list(report.aspects, old.aspects, 'aspects');
  if ((old.reach ?? 0) > report.reach && !report.reachFromArchive) { report.reach = old.reach; kept.push('reach'); }
  if ((old.awareness?.views ?? 0) > report.awareness.views && !report.awareness.fromArchive) {
    report.awareness = { ...old.awareness };
    kept.push('awareness');
  }
  delete report.reachFromArchive;
  delete report.awareness.fromArchive;
  if (kept.length) warnings.push(`kept last ${kept.join(', ')} (fewer posts left than before)`);
}

async function savePoster(id, slug, warnings) {
  try {
    const res = await request(`/entities/movie/${id}/image`, { raw: true });
    const buf = Buffer.from(await res.arrayBuffer());
    const ext = imageExt(buf);
    if (!ext) {
      warnings.push(`poster: AuraService returned something that isn't an image (${res.headers.get('content-type') ?? 'no type'}, ${buf.length} bytes); upload a new one`);
      return null;
    }
    const file = `${slug}.${ext}`;
    // drop an older copy saved with a different extension
    for (const f of await readdir(POSTERS_DIR)) if (f.startsWith(`${slug}.`) && f !== file) await rm(path.join(POSTERS_DIR, f));
    await writeFile(path.join(POSTERS_DIR, file), buf);
    return `/posters/${file}`;
  } catch (e) {
    if (e.status !== 404) warnings.push(`poster: ${e.message}`);
    return null;
  }
}

// Films whose release was postponed with no new date (src/data/postponed.json): written with no release date
let postponed = {};
try { postponed = JSON.parse(await readFile(path.join(ROOT, 'src/data/postponed.json'), 'utf8')); } catch { postponed = {}; }
const postponedOf = (slug) => (slug !== '_about' && postponed[slug]) || null;

async function readExisting(slug) {
  try { return JSON.parse(await readFile(path.join(FILMS_DIR, `${slug}.json`), 'utf8')); } catch { return null; }
}

// ---------- one film ----------

async function syncFilm({ movie, slug, stats, release, tmdbId: trackedTmdbId }) {
  const id = movie.id;
  const warnings = [];
  const existing = await readExisting(slug);
  const knownRelease = postponedOf(slug) ? null : movie.releaseDate ?? existing?.releaseDate ?? null;
  const releaseEnd = knownRelease ? addDays(knownRelease, AFTER_RELEASE_DAYS) : null;
  const end = releaseEnd && releaseEnd < today ? releaseEnd : today, start = addDays(end, -(LOOKBACK_DAYS - 1));

  const [detail, platform, awarenessAura, reachAura, overTime, aspectsAura, pulseAura, intentAura, authorAura, poster, archived, brk, reachArch] = await Promise.all([
    optional('details', `/entities/movie/${id}`, warnings),
    optional('sentiment', `/dashboard/${id}/platform-mentions`, warnings),
    optional('awareness', `/dashboard/${id}/awareness`, warnings),
    optional('reach', `/dashboard/${id}/reach-direct`, warnings),
    fetchDaily(id, start, end, warnings),
    optional('mention drivers', `/dashboard/${id}/review-aspect-breakdown`, warnings),
    optional('regions', `/dashboard/${id}/audience-pulse`, warnings),
    optional('top drivers', `/dashboard/${id}/content-intent-breakdown`, warnings),
    optional('author types', `/dashboard/${id}/author-type-breakdown`, warnings),
    savePoster(id, slug, warnings),
    archivedCounts(id, warnings),
    archivedBreakdowns(id, warnings),
    reachWithArchive(id, warnings),
  ]);

  // AuraService's panels only see posts not deleted yet: the archived ones are added back. If the archive
  // can't be read (brk null), AuraService's answers are used as they are and keepPanels() keeps what it lost.
  const pulse = pulseAura && { ...pulseAura, regions: addArchived(pulseAura.regions, 'region', 'mentionCount', brk?.region) };
  const authorB = authorAura && { ...authorAura, authorTypes: addArchived(authorAura.authorTypes, 'authorType', 'count', brk?.author_type) };
  const intentB = intentAura && { ...intentAura, intents: addArchived(intentAura.intents, 'contentIntent', 'count', brk?.content_intent) };
  const aspects = await aspectsWithArchive(id, aspectsAura, brk?.review_aspect, warnings);
  const reach = reachArch !== null ? { uniqueUsers: reachArch, fromArchive: true } : reachAura;
  const archAwareness = awarenessById?.get(id);
  const awareness = archAwareness ? { totalViews: archAwareness.views, awarenessLevel: archAwareness.level, fromArchive: true } : awarenessAura;

  const m = { ...movie, ...(detail ?? {}) };
  // a postponed film has no release date until a new one is announced (TMDB may still show the old one)
  const releaseDate = postponedOf(slug) ? null : m.releaseDate ?? existing?.releaseDate ?? null;
  const language = m.language ?? existing?.language ?? 'Tamil';

  // AuraService's totals decide whether the film has a report at all; the Whistle uses the screened counts.
  // If psql can't be read this run, the last screened counts in the film file are kept, so a score never
  // falls back to counting promotion.
  // AuraService only sees the posts not yet deleted; the archived ones are added back
  const auraSentiment = sentimentCounts(platform);
  for (const k of Object.keys(auraSentiment)) auraSentiment[k] += archived?.sentiment[k] ?? 0;
  const posts = auraSentiment.positive + auraSentiment.neutral + auraSentiment.negative;
  const counted = posts > 0
    ? (await screenedCounts(id, releaseDate, warnings))
      ?? (existing?.report?.screened ? { sentiment: existing.report.sentiment, phases: existing.report.phases ?? null, screened: existing.report.screened } : null)
    : null;
  if (posts > 0 && !counted) warnings.push('no screened counts: Whistle counts every post this run');
  const sentiment = counted?.sentiment ?? auraSentiment;
  // archived days are added to AuraService's (live) days; if the archive can't be read this run, the last
  // trend in the film file is kept rather than one missing its deleted posts
  const series = archived === null && existing?.report?.tracking && existing.report.mentions
    ? { ...existing.report.tracking, daily: existing.report.mentions.daily }
    : dailyMentions(overTime && [...overTime, ...(archived?.daily ?? []).filter((d) => d.date >= start && d.date <= end)]);

  let report = null;
  if (posts > 0) {
    const { top, where } = regions(pulse);
    // positive ÷ negative, straight from AuraService's Net Sentiment Score when it has one
    // (AuraService's covers only posts not yet deleted, so once any are archived it is worked out here)
    const hasArchive = (archived?.daily.length ?? 0) > 0;
    const net = auraSentiment.negative > 0
      ? +((hasArchive ? 0 : stats?.netSentimentScore) || auraSentiment.positive / auraSentiment.negative).toFixed(2)
      : null;
    const tracking = series ?? { start: addDays(today, -89), end: today, daily: [] };
    report = {
      tracking: { start: tracking.start, end: tracking.end },
      // genuine viewer posts only (screenedCounts); every scored post if psql has never been readable
      sentiment,
      // the same, split at release: null without a release date or without screened counts
      phases: counted?.phases ?? null,
      // { all, promotional, copies, irrelevant }: posts read and how many were left out; null without screened counts
      screened: counted?.screened ?? null,
      netSentiment: net,
      awareness: { level: awareness?.awarenessLevel ?? 'Unknown', views: awareness?.totalViews ?? 0, fromArchive: !!awareness?.fromArchive },
      reach: reach?.uniqueUsers ?? 0,
      reachFromArchive: !!reach?.fromArchive,
      mentions: { total: tracking.daily.reduce((s, v) => s + v, 0), daily: tracking.daily },
      regions: top,
      audience: { where, who: authorTypes(authorB), postType: intents(intentB), topics: topics(aspects) },
      aspects: aspectMoods(aspects),
    };
    // with the archive read, an empty panel is really empty (e.g. only "unknown" regions): nothing is kept then
    const fresh = breakdownReady && brk !== null;
    keepPanels(report, existing?.report, warnings, {
      regions: fresh && !!pulseAura, where: fresh && !!pulseAura, who: fresh && !!authorAura,
      postType: fresh && !!intentAura, topics: fresh && !!aspectsAura, aspects: fresh && !!aspectsAura,
    });
  }

  // TMDB (scripts/tmdb.mjs): cast, director, streaming in India and the OTT date. null without TMDB_API_KEY.
  const tmdbId = existing?.tmdbId ?? release?.tmdbId ?? trackedTmdbId ?? null;
  const tmdb = await tmdbDetails(tmdbId, releaseDate, warnings);

  // Streaming platforms: TMDB's (JustWatch) when it lists any, else ones someone checked by hand, else none.
  // (Made-up placeholder platforms were dropped on 2026-12-06: only real ones are shown.)
  const hasRealWatch = existing?.watch?.length > 0 && !existing.watchPlaceholder;
  const fromTmdb = tmdb?.watch.length > 0;
  const watch = fromTmdb ? tmdb.watch : hasRealWatch ? existing.watch : [];
  // The OTT release: platform it streams on (or will) and its Indian digital release date. A film file
  // with "ott": { ..., "manual": true } was set by hand (e.g. from the platform's announcement) and is kept.
  const ott = existing?.ott?.manual
    ? existing.ott
    : tmdb
      ? { platform: tmdb.watch[0] ?? null, date: tmdb.digitalDate, checkedOn: tmdb.checkedOn, manual: false, streaming: tmdb.watch.length > 0 }
      : existing?.ott ?? null;

  // A title someone set by hand (e.g. "G.D.N" for GD Naidu) is kept and the aura name becomes an alias;
  // a file this script created follows the name in AuraService.
  const curatedTitle = existing?.title && existing.title !== existing.auraName ? existing.title : null;
  const title = curatedTitle ?? m.name;
  const aka = [...new Set([...(existing?.aka ?? []), ...(title !== m.name ? [m.name] : [])])].filter((a) => a !== title);
  const genres = Array.isArray(m.genre) ? m.genre : String(m.genre ?? '').split(',').map((g) => g.trim()).filter(Boolean);

  const film = {
    sample: false,
    auraId: id,
    auraName: m.name,
    title,
    aka,
    titleConfirmed: existing?.titleConfirmed ?? true,
    language,
    industry: industryFor(m),
    year: releaseDate ? Number(releaseDate.slice(0, 4)) : existing?.year ?? new Date().getUTCFullYear(),
    releaseDate,
    featured: existing?.featured ?? false,
    poster: poster ?? existing?.poster ?? null,
    backdrop: existing?.backdrop ?? null,
    trailer: existing?.trailer ?? null,
    director: m.director || tmdb?.director || existing?.director || null,
    cast: m.actors?.length ? m.actors.slice(0, 4) : tmdb?.cast.length ? tmdb.cast : existing?.cast ?? [],
    genres: genres.length ? genres : existing?.genres ?? [],
    runtime: formatRuntime(m.runtime) ?? existing?.runtime ?? null,
    tmdbId,
    watch,
    watchCheckedOn: fromTmdb ? tmdb.checkedOn : hasRealWatch ? existing.watchCheckedOn ?? null : tmdb ? tmdb.checkedOn : null,
    watchPlaceholder: false,
    ott,
    syncedOn: today,
    // What the collector has gathered for this film (Tracked Releases admin page): every post collected,
    // scored for sentiment yet or not, summed over x_posts, instagram_posts, reddit_posts and
    // youtube_comments (not youtube_videos). It is the post count the site shows. Drives "Most talked
    // about". null for films the collector doesn't track.
    buzz: release ? {
      collected: collectedPosts(release),
      trackFrom: release.trackFrom ?? null,
      trackUntil: release.trackUntil ?? null,
      popularity: release.popularity ?? null,
    } : null,
    // true when the collector stopped tracking the film because most posts its keywords found weren't
    // about it (AuraService lowRelevance, e.g. "Relax", "High"). Such a film stays on /films and its own
    // page (searchable) but is kept off the homepage and the Whistle Race. If the tracked-releases call
    // failed this run (or an older AuraService doesn't send lowRelevance), the previous value is kept.
    trackingStopped: release?.lowRelevance ?? existing?.trackingStopped ?? false,
    // { was, since } when the release was postponed with no new date (src/data/postponed.json); wrongDate and
    // expected when the listed date was simply wrong (the film was never due then)
    postponed: postponedOf(slug) ? { was: postponedOf(slug).was, since: postponedOf(slug).since,
      wrongDate: !!postponedOf(slug).wrongDate, expected: postponedOf(slug).expected ?? null } : null,
    report,
  };

  await writeFile(path.join(FILMS_DIR, `${slug}.json`), `${JSON.stringify(film, null, 2)}\n`);
  // For the log only: positive ÷ genuine posts. The Whistle itself is worked out by the site (src/lib/score.ts)
  const genuine = sentiment.positive + sentiment.neutral + sentiment.negative;
  const score = posts && genuine ? Math.round((sentiment.positive / genuine) * 100) : null;
  return { slug, title: film.title, posts: genuine, score, warnings, poster: !!poster };
}

// ---------- main ----------

async function main() {
  await login();
  try {
    await execFileP('psql', ['-d', AURA_DB, '-q', '-v', 'ON_ERROR_STOP=1', '-f', SIGNALS_SQL]);
    signalsReady = true;
  } catch (e) {
    console.log(`  ! mention_signals: ${e.message.split('\n')[0]} (keeping each film's last screened counts)`);
  }
  try {
    const { stdout } = await execFileP('psql', ['-d', AURA_DB, '-Atc',
      "SELECT to_regclass('mention_daily_archive') IS NOT NULL AND to_regclass('mention_caption_archive') IS NOT NULL AND to_regclass('collected_post_archive') IS NOT NULL"]);
    archiveReady = stdout.trim() === 't';
    breakdownReady = archiveReady && (await psqlRows(
      "SELECT to_regclass('mention_breakdown_archive') IS NOT NULL AND to_regclass('mention_views_archive') IS NOT NULL AND to_regclass('mention_author_archive') IS NOT NULL"))[0]?.[0] === 't';
    // only once the posts purged before PostRetention archived breakdowns are filled in (BreakdownBackfill):
    // until then reach and views worked out here would be missing them
    breakdownReady = breakdownReady && (await psqlRows("SELECT count(*) FROM archive_meta WHERE key = 'breakdowns_backfilled'"))[0]?.[0] === '1';
  } catch (e) {
    console.log(`  ! archive tables: ${e.message.split('\n')[0]}`);
  }
  try {
    awarenessById = await awarenessWithArchive();
  } catch (e) {
    console.log(`  ! views with archive: ${e.message.split('\n')[0]} (AuraService's awareness this run)`);
  }
  await mkdir(POSTERS_DIR, { recursive: true });

  const movies = await request('/entities/movie');
  console.log(`AuraService has ${movies.length} movies.`);

  // The same film can be tracked by more than one owner (e.g. "Balan The Boy" and "Balan: The Boy").
  // Keep the copy with the most mentions.
  const withStats = await pool(movies, 8, async (movie) => ({
    movie,
    slug: movieSlug(movie),
    stats: await request(`/dashboard/${movie.id}/stats/avg`).catch(() => null),
  }));
  const bySlug = new Map();
  for (const x of withStats) {
    const prev = bySlug.get(x.slug);
    if (!prev || (x.stats?.totalMentions ?? 0) > (prev.stats?.totalMentions ?? 0)) bySlug.set(x.slug, x);
  }
  // The collector's tracked releases, for collected-post counts. Matched by entity id, then by name
  // (the copy kept above may belong to a different owner than the one the release was added for).
  const releases = await request('/admin/tracked-releases?scope=all').catch((e) => {
    console.log(`  ! tracked releases: ${e.message} (no collected-post counts this run)`);
    return [];
  });
  const releaseById = new Map(), releaseByName = new Map();
  for (const r of releases) {
    for (const e of r.platformEntities ?? []) releaseById.set(e.entityId, r);
    releaseByName.set(String(r.entityName).toLowerCase(), r);
  }
  // posts the collector gathered that AuraDataCopierService has since deleted, by entity name
  const archivedCollected = new Map(); // lower-cased entity -> { x, instagram, ... }
  if (archiveReady) {
    try {
      const { stdout } = await execFileP('psql', ['-d', AURA_DB, '-v', 'ON_ERROR_STOP=1', '-AtF', '|', '-c',
        'SELECT entity, platform, posts FROM collected_post_archive']);
      for (const line of stdout.trim().split('\n').filter(Boolean)) {
        const [entity, platform, n] = line.split('|');
        const k = entity.toLowerCase();
        archivedCollected.set(k, { ...(archivedCollected.get(k) ?? {}), [platform]: Number(n) });
      }
    } catch (e) {
      console.log(`  ! collected_post_archive: ${e.message.split('\n')[0]} (collected counts leave out deleted posts this run)`);
    }
  }
  for (const r of releases) {
    const extra = archivedCollected.get(String(r.entityName).toLowerCase());
    if (!extra) continue;
    r.collected = { ...(r.collected ?? {}) };
    for (const [k, n] of Object.entries(extra)) r.collected[k] = (Number(r.collected[k]) || 0) + n;
    r.collectedTotal = (r.collectedTotal ?? 0) + Object.values(extra).reduce((a, b) => a + b, 0);
  }
  // TMDB ids of the collector's tracked releases, by entity name (for cast, streaming and OTT dates)
  const tmdbByName = new Map();
  if (tmdbEnabled()) {
    try {
      const { stdout } = await execFileP('psql', ['-d', AURA_DB, '-v', 'ON_ERROR_STOP=1', '-AtF', '|', '-c',
        'SELECT entity_name, tmdb_id FROM tracked_releases WHERE tmdb_id IS NOT NULL']);
      for (const line of stdout.trim().split('\n').filter(Boolean)) {
        const [name, id] = line.split('|');
        tmdbByName.set(name.toLowerCase(), Number(id));
      }
    } catch (e) {
      console.log(`  ! tracked_releases tmdb ids: ${e.message.split('\n')[0]} (films without a tmdbId get no TMDB details)`);
    }
  } else {
    console.log('  (no TMDB_API_KEY: cast, streaming and OTT dates are left as they are)');
  }
  for (const x of bySlug.values()) {
    x.release = releaseById.get(x.movie.id) ?? releaseByName.get(String(x.movie.name).toLowerCase()) ?? null;
    x.tmdbId = tmdbByName.get(String(x.release?.entityName ?? x.movie.name).toLowerCase()) ?? null;
  }
  let targets = [...bySlug.values()];
  if (only) {
    targets = targets.filter((t) => t.slug === only);
    if (!targets.length) throw new Error(`No AuraService movie maps to "${only}"`);
  }

  const results = await pool(targets, CONCURRENCY, async (t) => {
    const r = await syncFilm(t);
    const score = r.score === null ? 'score coming soon' : `${r.score}% positive from ${r.posts} genuine posts`;
    console.log(`  ${r.slug.padEnd(34)} ${score}${r.poster ? '' : ' · no poster'}`);
    r.warnings.forEach((w) => console.log(`      ! ${w}`));
    return r;
  });

  await saveTmdbCache();
  const scored = results.filter((r) => r.score !== null).length;
  console.log(`\nWrote ${results.length} films (${scored} scored, ${results.length - scored} coming soon) to src/data/films/.`);
}

main().catch((e) => {
  console.error(`\nsync failed: ${e.message}`);
  process.exit(1);
});
