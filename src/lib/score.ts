// The Whistle Score and its bands. Keep this the only place the formula lives.

export { TIERS, type Tier } from './tiers';
import { TIERS, type Tier } from './tiers';

/** 62 -> "62% Whistle" */
export const scoreLabel = (score: number) => `${score}% Whistle`;

/**
 * Genuine viewer posts by tone. `people`: how many different accounts posted them (the sync counts it,
 * scripts/sync-aura.mjs peopleCounts); missing in a file synced before 2026-12-09, when the post count stands in.
 */
export type Sentiment = { positive: number; neutral: number; negative: number; people?: number };

// ---------- the formula ----------
//
//              positive + w·neutral + m·μ
//   Whistle = ─────────────────────────── × 100
//                   all posts + m
//
// 1. A neutral post counts as w of a cheer, ⅓ to ½ depending on how much talk there is (neutralWeight).
//    Neutral posts are partly news and promotion ("5 days to go"), partly lukewarm opinions, so they
//    neither count fully against a film (that marks it down for being talked about) nor get dropped (a
//    film whose talk is mostly neutral isn't a crowd-pleaser).
// 2. Bayesian average. Every film starts from the catalog's typical score μ, worth m posts. A film with
//    20 posts sits near μ; one with 2,000 is almost entirely its own. So the more posts we read, the
//    more the score is the film's own.
// 3. Only genuine viewer posts count. The sync leaves out promotion, the film's own team, news and box
//    office posts, campaign waves, and counts a caption pasted by many accounts once (report.sentiment, see
//    scripts/sync-aura.mjs screenedCounts). A Whistle is listed, ranked and promoted only once at least
//    MIN_GENUINE_PEOPLE different people have posted them (hasWhistle; posts until 2026-12-09, changed at the
//    user's request): one fan can post twenty times, and a campaign is many posts from few accounts, so the
//    number of people says how many really talked about the film. Below that the film's own page still shows
//    it, tagged FEW_POSTS_TAG; elsewhere the film carries the FEW_POSTS_SHORT tag instead of a number.

/** Every sentiment-scored post: the evidence behind a Whistle. */
export const totalPosts = (s: Sentiment) => s.positive + s.neutral + s.negative;

/**
 * How much a neutral post counts toward the cheers. It grows with how much talk there is: ⅓ up to
 * 1,000 posts, ½ from 4,000 posts, and in between it rises in a straight line (2,500 posts -> 5/12).
 * A film with little talk has to earn its Whistle with outright cheers.
 */
export const NEUTRAL_LOW = { posts: 1000, weight: 1 / 3 };
export const NEUTRAL_HIGH = { posts: 4000, weight: 1 / 2 };
export function neutralWeight(posts: number): number {
  const t = Math.min(1, Math.max(0, (posts - NEUTRAL_LOW.posts) / (NEUTRAL_HIGH.posts - NEUTRAL_LOW.posts)));
  return NEUTRAL_LOW.weight + t * (NEUTRAL_HIGH.weight - NEUTRAL_LOW.weight);
}

/** m: how many posts the catalog prior is worth. Past this, a film's own posts outweigh it. */
export const PRIOR_WEIGHT = 50;

/** A Whistle is listed, ranked and promoted only once at least this many different people posted its genuine posts. */
export const MIN_GENUINE_PEOPLE = 200;
/**
 * Languages whose films are talked about online far less, so the minimum is lower: even Kannada's
 * biggest releases of Nov-Dec 2026 drew 100-425 genuine posts (Telugu's 1,300-3,400), and at 200 none
 * but one was ever listed. 100 posts still pin a Whistle to about ±8 points.
 */
export const MIN_GENUINE_PEOPLE_BY_LANGUAGE: Record<string, number> = {
  Kannada: 100,
  // Regional languages tracked from 2026-12-12 (user's choice: 100, like Kannada).
  Gujarati: 100, Odia: 100, Assamese: 100, Bhojpuri: 100, Tulu: 100, Haryanvi: 100,
};
/** The people a film in this language needs posting genuine posts for a listed Whistle. */
export const minGenuinePeople = (language?: string | null) =>
  (language && MIN_GENUINE_PEOPLE_BY_LANGUAGE[language]) || MIN_GENUINE_PEOPLE;
/** How many different people posted these genuine posts (the post count for a file synced before people were counted). */
export const genuinePeople = (s: Sentiment) => s.people ?? totalPosts(s);
/** Shown with a Whistle worked out from posts by fewer than minGenuinePeople people (film page only). */
export const FEW_POSTS_TAG = 'Very few people posting';
/** Where a film has posts but too few genuine ones for a listed Whistle (cards, boards, Race). */
export const FEW_POSTS_SHORT = 'Few posts';
/** Enough people behind the genuine posts to show a Whistle (minGenuinePeople for the film's language). */
export const hasWhistle = (s: Sentiment, language?: string | null) => genuinePeople(s) >= minGenuinePeople(language);

const cheers = (s: Sentiment) => s.positive + neutralWeight(totalPosts(s)) * s.neutral;

// μ: the typical film's share, each real film counted once (so blockbusters don't set it), worked out
// from the film files at build time. Sample films (invented numbers) and films with no posts are left
// out, and so are films with fewer than MIN_GENUINE_PEOPLE people posting (no Whistle of their own). Falls back to 0.65 before there
// are any such films.
const filmFiles = import.meta.glob<{ sample?: boolean; language?: string; report?: { sentiment: Sentiment } | null }>(
  '../data/films/*.json',
  { eager: true, import: 'default' },
);
const ratios = Object.values(filmFiles)
  .filter((f) => !f.sample && f.report && hasWhistle(f.report.sentiment, f.language))
  .map((f) => cheers(f.report!.sentiment) / totalPosts(f.report!.sentiment));
export const PRIOR_MEAN = ratios.length ? ratios.reduce((a, b) => a + b, 0) / ratios.length : 0.65;

/** The Whistle as a 0-1 share, unrounded. */
export const whistleShare = (s: Sentiment, mean = PRIOR_MEAN) =>
  (cheers(s) + PRIOR_WEIGHT * mean) / (totalPosts(s) + PRIOR_WEIGHT);

/** The Whistle, 0-100, from any counts. See the formula above. Pages show filmWhistle instead. */
export function whistleScore(s: Sentiment): number {
  return Math.round(whistleShare(s) * 100);
}

/** The Whistle lists and cards show for these counts: null below minGenuinePeople (FEW_POSTS_SHORT). */
export function filmWhistle(s: Sentiment, language?: string | null): number | null {
  return hasWhistle(s, language) ? whistleScore(s) : null;
}

/** ± points around the Whistle (95% interval): about ±11 from 20 posts, ±2 from 1,000. */
export function whistleMargin(s: Sentiment): number {
  const p = whistleShare(s);
  return Math.round(196 * Math.sqrt((p * (1 - p)) / (totalPosts(s) + PRIOR_WEIGHT)));
}

// ---------- pre-release vs current ----------
//
// Each film's posts are split at its release date (report.phases, from scripts/sync-aura.mjs) and each
// half gets its own Whistle, worked out with the formula above:
//   pre      posts before release day: the pre-release buzz
//   current  posts from release day on: the "Current Whistle Score", what the crowd says having seen it
// Each needs minGenuinePeople (by language) people posting in that half. The headline is the Current Whistle Score once the
// film is out and has enough posts since release. A released film without that falls back to the Whistle
// from all its posts if MIN_GENUINE_PEOPLE people posted them. An upcoming film shows its pre-release Whistle. With
// neither, there is no listed score ('none'): head.sentiment is then the posts the film page still scores,
// tagged FEW_POSTS_TAG: for a released film its posts from release day on once there are
// MIN_POSTS_SINCE_RELEASE of them (since 2026-12-07; before, all its posts, so trailer hype and comment bots
// outweighed the few real reactions, e.g. Pizza Boys 72 vs 62), else all its posts (a handful would only
// show the catalog prior μ); for an upcoming film its pre-release posts. head.from says which. A film without phases (no release date) has its single Whistle or none.

/** Posts since release a released film below the minimum needs before its few-posts Whistle uses only them. */
export const MIN_POSTS_SINCE_RELEASE = 10;

export type HeadKind = 'current' | 'pre' | 'overall' | 'none';
export type Phases = {
  pre: number | null; // null below MIN_GENUINE_PEOPLE people posting before release
  current: number | null; // null until MIN_GENUINE_PEOPLE people have posted from release day on
  // `sentiment` is what the headline is (or, for 'none', would be) worked out from; `score` is null for 'none'
  head: { kind: HeadKind; label: string; sentiment: Sentiment; score: number | null; from: 'pre' | 'post' | 'all' };
};
export const HEAD_LABEL: Record<HeadKind, string> = { current: 'Current Whistle Score', pre: 'Pre-release Whistle', overall: 'Whistle Score', none: 'Whistle Score' };

export function whistlePhases(
  report: { sentiment: Sentiment; phases?: { pre: Sentiment; post: Sentiment } | null },
  releaseDate: string | null,
  language?: string | null,
  now = Date.now(),
): Phases {
  const head = (kind: HeadKind, sentiment: Sentiment, from: 'pre' | 'post' | 'all', label = HEAD_LABEL[kind]) =>
    ({ kind, label, sentiment, score: kind === 'none' ? null : whistleScore(sentiment), from });
  const overall = filmWhistle(report.sentiment, language);
  const ph = report.phases;
  if (!ph) return { pre: null, current: null, head: head(overall !== null ? 'overall' : 'none', report.sentiment, 'all') };
  const released = !!releaseDate && Date.parse(`${releaseDate}T00:00:00Z`) <= now;
  const pre = filmWhistle(ph.pre, language);
  const current = released ? filmWhistle(ph.post, language) : null;
  if (current !== null) return { pre, current, head: head('current', ph.post, 'post') };
  if (released && overall !== null) return { pre, current, head: head('overall', report.sentiment, 'all') };
  if (released && totalPosts(ph.post) >= MIN_POSTS_SINCE_RELEASE) return { pre, current, head: head('none', ph.post, 'post', HEAD_LABEL.current) };
  if (released) return { pre, current, head: head('none', report.sentiment, 'all') };
  return { pre, current, head: head(pre !== null ? 'pre' : 'none', ph.pre, 'pre') };
}

/**
 * The Whistle a film is shown with everywhere (cards, /films, Home, menus, badge, data feed): the same
 * headline as its own page (whistlePhases): the Current Whistle Score once released, else the pre-release
 * Whistle, else the all-posts Whistle. null when that headline has too few genuine posts.
 */
export function headWhistle(
  report: { sentiment: Sentiment; phases?: { pre: Sentiment; post: Sentiment } | null } | null | undefined,
  releaseDate: string | null,
  language?: string | null,
  now = Date.now(),
): number | null {
  return report ? whistlePhases(report, releaseDate, language, now).head.score : null;
}

export function tierFor(score: number): Tier {
  return TIERS.find((t) => score >= t.min && score <= t.max) ?? TIERS[TIERS.length - 1];
}

export function sentimentShares(s: Sentiment) {
  const total = s.positive + s.neutral + s.negative || 1;
  return {
    positive: Math.round((s.positive / total) * 100),
    neutral: Math.round((s.neutral / total) * 100),
    negative: Math.round((s.negative / total) * 100),
  };
}

/** 3400 -> "3.4K", 30100000 -> "30.1M" */
export function compact(n: number): string {
  if (n >= 1e6) return `${+(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${+(n / 1e3).toFixed(1)}K`;
  return String(n);
}

export function formatDate(iso: string, opts: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' }) {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', ...opts });
}

export function daysBetween(start: string, end: string) {
  return Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86400000) + 1;
}

export const RELEASE_WINDOW_DAYS = 7; // timelines open on the week either side of release

function shiftIso(iso: string, n: number) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/**
 * Daily mentions laid out on a calendar that always covers release ± RELEASE_WINDOW_DAYS, plus any tracked
 * days outside it. Days the collector never tracked are null (drawn as no data, not as zero). Without a
 * release date the window is the last 15 tracked days.
 */
export function releaseTimeline(daily: number[], start: string, end: string, releaseDate: string | null) {
  const anchor = releaseDate ?? shiftIso(end, -RELEASE_WINDOW_DAYS);
  const winFrom = shiftIso(anchor, -RELEASE_WINDOW_DAYS);
  const winTo = shiftIso(anchor, RELEASE_WINDOW_DAYS);
  const from = winFrom < start ? winFrom : start;
  const to = winTo > end ? winTo : end;
  const days = daysBetween(from, to);
  const lead = daysBetween(from, start) - 1; // calendar index of tracking.start
  const tracked = daysBetween(start, end);
  const values: (number | null)[] = Array.from({ length: days }, (_, i) => {
    const t = i - lead;
    return t >= 0 && t < tracked ? daily[t] ?? 0 : null;
  });
  const winStart = daysBetween(from, winFrom) - 1;
  return {
    from, values, days,
    dateAt: (i: number) => shiftIso(from, i),
    winStart, winEnd: winStart + 2 * RELEASE_WINDOW_DAYS,
    release: releaseDate ? winStart + RELEASE_WINDOW_DAYS : null,
  };
}

/**
 * The Whistle from the genuine posts a film has when fewer than MIN_GENUINE_PEOPLE people posted them (headWhistle is
 * null then): the score its own page shows tagged FEW_POSTS_TAG. null when the film has a listed Whistle, or
 * no genuine posts at all. Shown with a dashed outline wherever it appears.
 */
export function fewWhistle(
  report: { sentiment: Sentiment; phases?: { pre: Sentiment; post: Sentiment } | null } | null | undefined,
  releaseDate: string | null,
  language?: string | null,
): number | null {
  if (!report) return null;
  const head = whistlePhases(report, releaseDate, language).head;
  return head.kind === 'none' && totalPosts(head.sentiment) > 0 ? whistleScore(head.sentiment) : null;
}
