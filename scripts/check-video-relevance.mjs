// Asks aura-llm, once per YouTube video and film, whether the video is about that film, and stores the
// answer in youtube_video_relevance (created by scripts/sql/mention-signals.sql). mention_signals then
// leaves out, as 'irrelevant', every comment on a video judged to be about something else.
//
// Why: the collector finds videos by keyword, so a generic title pulls in other works' videos (Father: a
// video essay on The Father (2020), Sri Lankan "Father" songs; High: Elton John; Train: Unstoppable). The
// analyser judges each comment alone and is inconsistent within one video: on that Father essay it tagged
// 19 comments off-topic and passed 27 as viewers' opinions. Whether a video is about the film is a fact
// about the video, so it is asked once, from the video's title, channel, upload date and a few comments.
//
// Only a clear "no" excludes a video; "unsure" (or an unreadable reply) keeps its comments. A video is
// checked once; a failed call is retried on the next run. A verdict corrected by hand (manual = true) is kept:
//   UPDATE youtube_video_relevance SET verdict = 'yes', manual = true, reason = '...' WHERE video_id = '...';
//
//   AURA_DB=aura                              psql database (default aura)
//   AURA_LLM_URL=http://localhost:1025/api/chat
//   RELEVANCE_RECHECK=1                       ask again for every video, not only new ones
//   RELEVANCE_ONLY=slug1,slug2                only these films' videos
//   RELEVANCE_DRY=1                           print the verdicts, store nothing
import { readdir, readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

const run = promisify(execFile);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const FILMS_DIR = path.join(ROOT, 'src/data/films');
const DB = process.env.AURA_DB || 'aura';
const LLM_URL = process.env.AURA_LLM_URL || 'http://localhost:1025/api/chat';
const RECHECK = process.env.RELEVANCE_RECHECK === '1';
const DRY = process.env.RELEVANCE_DRY === '1';
const ONLY = process.env.RELEVANCE_ONLY?.split(',').map((s) => s.trim()).filter(Boolean);
const PARALLEL = 6;
const SAMPLE_COMMENTS = 6;
const ATTEMPTS = 3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function psqlJson(sql) {
  const { stdout } = await run('psql', ['-X', '-d', DB, '-v', 'ON_ERROR_STOP=1', '-At', '-c', sql], { maxBuffer: 64 << 20 });
  return JSON.parse(stdout.trim() || 'null') ?? [];
}

/** The film's details, from its file plus tracked_releases (original title, context terms) when tracked. */
async function loadFilms() {
  const byId = new Map();
  for (const f of (await readdir(FILMS_DIR)).filter((f) => f.endsWith('.json'))) {
    const film = JSON.parse(await readFile(path.join(FILMS_DIR, f), 'utf8'));
    if (film.sample || !film.auraId) continue;
    byId.set(film.auraId, { slug: f.slice(0, -5), ...film });
  }
  const tracked = await psqlJson(`SELECT json_agg(json_build_object('id', me.id, 'original', t.original_title,
      'context', t.context_terms, 'genres', t.genres)) FROM managed_entities me JOIN tracked_releases t ON t.entity_name = me.name`);
  for (const t of tracked) if (byId.has(t.id)) Object.assign(byId.get(t.id), { original: t.original, context: t.context, trGenres: t.genres });
  return byId;
}

function filmBlock(f) {
  const bits = [
    `Title: ${f.title}${f.original && f.original !== f.title ? ` (original title: ${f.original})` : ''}${f.aka?.length ? `; also called ${f.aka.join(', ')}` : ''}`,
    `Language: ${f.language}`,
    f.postponed?.wrongDate ? `Release date: not announced${f.postponed.expected ? ` (expected ${f.postponed.expected})` : ''}`
      : f.postponed ? `Release: was due ${f.postponed.was}, postponed, no new date` : `Release date: ${f.releaseDate ?? 'not announced'}`,
    f.director && `Director: ${f.director}`,
    (f.context || f.cast?.length) && `Cast and crew: ${f.context || f.cast.join(', ')}`,
    (f.trGenres || f.genres?.length) && `Genres: ${f.trGenres || f.genres.join(', ')}`,
  ];
  return bits.filter(Boolean).join('\n');
}

function prompt(f, v) {
  return `You check whether a YouTube video is about a particular Indian film. Its comments were collected because they matched the film's name, but other works with a similar name (an older film, a film in another language or country, a song, a Hollywood film, a TV show, or something that isn't a film at all) also match.

THE FILM
${filmBlock(f)}

THE VIDEO
Title: ${v.title || '(unknown)'}
Channel: ${v.channel || '(unknown)'}
Uploaded: ${v.uploaded || '(unknown)'}
Some of its comments:
${v.comments.map((c) => `- ${c.replace(/\s+/g, ' ').slice(0, 200)}`).join('\n') || '(none)'}

Answer "yes" if the video is about THIS film: its trailer, teaser, songs, scenes, review, reaction, public talk, interview or promotion with its cast and crew, news about it, or a show that discusses it among other films.
The cast list may be incomplete: a star who presents or produces the film, or a channel discussing it, still makes the video about it. If THE FILM is a re-release of an older film, videos of the original film are about it.
Answer "no" if the video is about a different work or subject that shares the name, e.g. another film of the same or a similar title (other language, country or year), a cast member's other film, a music video unrelated to this film, or a non-film topic.
Answer "unsure" if the title, channel and comments don't make it clear.
Check the language, the cast, the year and the channel against THE FILM. A video uploaded long before the film was announced is usually about something else.

Reply with JSON only: {"about_film": "yes" | "no" | "unsure", "reason": "<one short sentence>"}`;
}

async function askOnce(text) {
  const res = await fetch(LLM_URL, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: text }),
    signal: AbortSignal.timeout(180_000),
  });
  const body = (await res.text()).trim();
  // aura-llm answers HTTP 200 with "Error from Ollama: ..." / "Internal Server Error: ..." when the model fails
  if (!res.ok || /^(error|internal server error)\b/i.test(body)) throw new Error(`aura-llm: ${body.slice(0, 120) || res.status}`);
  const json = body.match(/\{[\s\S]*\}/)?.[0];
  const parsed = json && JSON.parse(json);
  const verdict = String(parsed?.about_film ?? '').toLowerCase();
  if (!['yes', 'no', 'unsure'].includes(verdict)) throw new Error(`unreadable reply: ${body.slice(0, 120)}`);
  return { verdict, reason: String(parsed.reason ?? '').slice(0, 300) };
}

async function ask(text) {
  for (let attempt = 1; ; attempt++) {
    try { return await askOnce(text); } catch (e) {
      if (attempt >= ATTEMPTS) throw e;
      await sleep(attempt === 1 ? 10_000 : 30_000);
    }
  }
}

async function main() {
  const films = await loadFilms();
  // every (video, film) pair behind a live mention, with the video's details and a few longer comments
  const pairs = await psqlJson(`
    WITH p AS (
      SELECT DISTINCT y.video_id, me.managed_entity_id AS entity_id
      FROM mentions m JOIN youtube_comments y ON m.platform = 'YOUTUBE' AND y.id = m.post_id
      JOIN mention_entities me ON me.mention_id = m.id)
    SELECT json_agg(json_build_object('video', p.video_id, 'entity', p.entity_id,
      'title', coalesce(v.title, (SELECT max(video_title) FROM youtube_comments c WHERE c.video_id = p.video_id)),
      'channel', v.channel_title, 'uploaded', v.published_at::date,
      'comments', (SELECT coalesce(json_agg(t), '[]') FROM (SELECT DISTINCT ON (length(text)) text t FROM youtube_comments c
                    WHERE c.video_id = p.video_id AND length(text) BETWEEN 15 AND 400 ORDER BY length(text) DESC LIMIT ${SAMPLE_COMMENTS}) s)))
    FROM p LEFT JOIN LATERAL (SELECT title, channel_title, published_at FROM youtube_videos v
                              WHERE v.video_id = p.video_id ORDER BY last_refreshed_at DESC NULLS LAST LIMIT 1) v ON true
    ${RECHECK ? '' : 'WHERE NOT EXISTS (SELECT 1 FROM youtube_video_relevance r WHERE r.video_id = p.video_id AND r.entity_id = p.entity_id)'}`);

  const queue = pairs.filter((p) => films.has(p.entity) && (!ONLY || ONLY.includes(films.get(p.entity).slug)));
  console.log(`video relevance: ${queue.length} video(s) to check`);
  const results = [];
  let failed = 0;
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    for (let p; (p = queue.shift());) {
      const f = films.get(p.entity);
      try {
        const { verdict, reason } = await ask(prompt(f, p));
        results.push({ video_id: p.video, entity_id: p.entity, verdict, reason });
        if (DRY || verdict !== 'yes') console.log(`  ${f.slug.padEnd(28)} ${verdict.padEnd(6)} ${p.video} ${(p.title ?? '').slice(0, 60)} | ${reason}`);
      } catch (e) {
        failed++;
        console.log(`  ! ${f.slug} ${p.video}: ${e.message}`);
      }
    }
  }));
  if (!DRY && results.length) {
    const tag = `j${randomBytes(6).toString('hex')}`;
    await run('psql', ['-X', '-d', DB, '-v', 'ON_ERROR_STOP=1', '-q', '-c', `
      INSERT INTO youtube_video_relevance (video_id, entity_id, verdict, reason, checked_at)
      SELECT video_id, entity_id, verdict, reason, now() FROM json_to_recordset($${tag}$${JSON.stringify(results)}$${tag}$)
        AS r(video_id text, entity_id bigint, verdict text, reason text)
      ON CONFLICT (video_id, entity_id) DO UPDATE SET verdict = EXCLUDED.verdict, reason = EXCLUDED.reason, checked_at = now()
      WHERE NOT youtube_video_relevance.manual`]);
  }
  const no = results.filter((r) => r.verdict === 'no').length;
  console.log(`video relevance: ${results.length} checked (${no} not about the film), ${failed} failed${DRY ? ' (dry run, nothing stored)' : ''}`);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
