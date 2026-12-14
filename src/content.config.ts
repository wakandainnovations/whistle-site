import { defineCollection } from 'astro:content';
import { glob } from 'astro/loaders';
import { z } from 'astro/zod';

// One JSON file per film in src/data/films. The file name becomes the page address:
// src/data/films/karuppu.json -> /films/karuppu
// A film with "report": null is listed with its poster and trailer and shows "Score coming soon".
// The full field guide for whoever exports the data is in DATA_FORMAT.md.

const share = z.tuple([z.string(), z.number().min(0).max(100)]);

const sentiment = z.object({
  positive: z.number().int().min(0),
  neutral: z.number().int().min(0),
  negative: z.number().int().min(0),
  // how many different people posted these posts (scripts/sync-aura.mjs peopleCounts); a Whistle is listed once
  // enough people are behind it (src/lib/score.ts). Missing in files synced before 2026-12-09.
  people: z.number().int().min(0).optional(),
});

const report = z.object({
  tracking: z.object({ start: z.string(), end: z.string() }),
  // Genuine viewer posts only: promotion, the film's team, news / box office posts and copies of one caption
  // are left out (scripts/sync-aura.mjs screenedCounts). The Whistle is worked out from these.
  sentiment,
  // `sentiment` split at the release date: posts before release day, and from release day on.
  // null for a film with no release date. See whistlePhases in src/lib/score.ts.
  phases: z.object({ pre: sentiment, post: sentiment }).nullable().default(null),
  // Every sentiment-scored post about the film, and how many of them `sentiment` leaves out. `irrelevant`
  // counts off-topic posts that only matched the title's words; they are not in `all`. null for a
  // film synced before screening existed (its `sentiment` then counts every post).
  screened: z.object({ all: z.number().int().min(0), promotional: z.number().int().min(0), copies: z.number().int().min(0), irrelevant: z.number().int().min(0).default(0) }).nullable().default(null),
  // Positive ÷ negative (AuraService's Net Sentiment Score). null when nobody complained.
  netSentiment: z.number().nullable(),
  awareness: z.object({ level: z.string(), views: z.number().int().min(0) }),
  reach: z.number().int().min(0),
  mentions: z.object({
    total: z.number().int().min(0),
    // One number per day starting at tracking.start. Missing trailing days count as zero.
    daily: z.array(z.number().min(0)),
  }),
  regions: z.array(share),
  audience: z.object({
    where: z.array(share),
    who: z.array(share),
    postType: z.array(share),
    topics: z.array(share),
  }),
  // How the crowd felt about each aspect (story, acting, songs...): posts about it, their average
  // sentiment score (0-100) and the majority mood. Most-discussed first.
  aspects: z.array(z.object({
    label: z.string(),
    posts: z.number().int().min(0),
    score: z.number().min(0).max(100),
    mood: z.enum(['positive', 'neutral', 'negative']),
  })).default([]),
});

const films = defineCollection({
  loader: glob({ pattern: '**/*.json', base: './src/data/films' }),
  schema: z.object({
    // true = the report numbers are invented for the prototype. Never launch a film with sample: true.
    sample: z.boolean().default(false),
    // Set by scripts/sync-aura.mjs: the movie's AuraService entity id and name. null for films not in AuraService.
    auraId: z.number().int().nullable().default(null),
    auraName: z.string().nullable().default(null),
    syncedOn: z.string().nullable().default(null),
    // From the Aura collector (Tracked Releases): posts collected so far, scored or not, and the window it
    // scans (7 days either side of release). null for films the collector doesn't track.
    buzz: z.object({
      collected: z.number().int().min(0),
      trackFrom: z.string().nullable(),
      trackUntil: z.string().nullable(),
      popularity: z.number().nullable(),
    }).nullable().default(null),
    // true = the collector stopped tracking it as off-topic (most posts its keywords found weren't about
    // the film). Kept off the homepage and the Whistle Race; still on /films, searchable, with its page.
    trackingStopped: z.boolean().default(false),
    // Release postponed with no new date (src/data/postponed.json): releaseDate is null, the film counts as
    // upcoming, and like trackingStopped it's kept off the homepage and the Whistle Race. `was` is the old date.
    // wrongDate: the listed date was wrong (the film was never due then); expected: the makers' word, e.g. "2027".
    postponed: z.object({ was: z.string(), since: z.string(), wrongDate: z.boolean().default(false),
      expected: z.string().nullable().default(null) }).nullable().default(null),
    title: z.string(),
    // Other names people search for, e.g. ["GD Naidu"]
    aka: z.array(z.string()).default([]),
    titleConfirmed: z.boolean().default(true),
    language: z.string(),
    industry: z.enum(['south', 'hindi', 'hollywood']),
    year: z.number().int(),
    releaseDate: z.string().nullable().default(null),
    featured: z.boolean().default(false),

    poster: z.string().nullable().default(null),
    backdrop: z.string().nullable().default(null),
    trailer: z.object({ youtubeId: z.string(), channel: z.string(), kind: z.enum(['trailer', 'teaser', 'showcase']).default('trailer') }).nullable().default(null),
    director: z.string().nullable().default(null),
    cast: z.array(z.string()).default([]),
    genres: z.array(z.string()).default([]),
    runtime: z.string().nullable().default(null),
    tmdbId: z.number().int().nullable().default(null),
    // Streaming platforms in India, e.g. ["Netflix", "Prime Video"], and the date they were checked
    watch: z.array(z.string()).default([]),
    watchCheckedOn: z.string().nullable().default(null),
    // true = `watch` is placeholder data (AuraService has no streaming API yet). The film page says so.
    watchPlaceholder: z.boolean().default(false),
    // The OTT (streaming) release in India: the platform it streams on or will, and its digital release
    // date, from TMDB (scripts/tmdb.mjs) or set by hand with manual: true (the sync then keeps it).
    // null = never checked. platform/date null = not announced as of checkedOn. A platform with streaming:
    // false and no date = platform announced, OTT date not yet.
    ott: z.object({
      platform: z.string().nullable().default(null),
      date: z.string().nullable().default(null),
      checkedOn: z.string().nullable().default(null),
      manual: z.boolean().default(false),
      // false = the platform is announced (it holds the rights) but the film isn't streaming yet. null = not
      // said: a platform with no date then counts as streaming now (what TMDB's provider list means).
      streaming: z.boolean().nullable().default(null),
      // where a hand-set value came from (the announcement's URL)
      source: z.string().nullable().default(null),
    }).nullable().default(null),

    report: report.nullable().default(null),
  }),
});

export const collections = { films };

export type FilmReport = z.infer<typeof report>;
