-- mention_signals: per mention, whether the Whistle Score leaves it out and the key copies of one caption share.
-- Applied by scripts/sync-aura.mjs before every sync (dropped and re-created, so edits here go live on the next sync).
--
-- excluded_as = 'promotional' when the post is not a viewer's own reaction (the Race page promise: "genuine user
-- review posts, excluding promotion, news and media review, film's own team and box office tracker posts"):
--   * is_promotional, set by AuraSentimentAnalyser's promotional check (prompt.promotional.movie, pass promo_v2)
--   * the author is the film's studio/team (author_type official_studio)
--   * the post is promotion, news, box office or ticket talk (content_intent from the analyser's classification)
--   * an Instagram caption tagging 3+ accounts (paid collab posts tag the cast, crew and production house)
--   * a YouTube comment inside a bot burst (youtube_comment_bursts, below)
--   * an X post inside a campaign wave (x_post_waves, below)
-- excluded_as = 'irrelevant' when the analyser's classification says the post isn't about the film at all
-- or, for a YouTube comment, when its video was judged to be about something else (youtube_video_relevance)
-- (content_intent 'irrelevant'): generic titles (Train, Mr. Jack, Father, Pizza Boys, "AOT") match everyday
-- posts. Since 2026-12-02 AuraSentimentAnalyser (invalidateIrrelevant) sets these posts' score to 0 and removes
-- them from mentions itself, so this is a safety net for a post copied before that ran. topic_category alone is
-- not used: about half of the posts tagged irrelevant only there are real ones ("#AakasamLoOkaTara Chudandi").
-- Checked first, so an off-topic post is reported as off-topic even if it also looks promotional.
-- caption_key: lower-cased text without links, @handles, #tags, digits, emoji or punctuation. Meme pages paste one
-- caption with different emoji, so copies share it; the sync counts each caption once per film (when 30+ letters).
BEGIN;
SET LOCAL client_min_messages = warning;
DROP VIEW IF EXISTS mention_signals;

-- youtube_comment_bursts: YouTube comments posted by a bot farm. Found 2026-12-07 on Pizza Boys and Many Many Happy
-- Returns: 25-37 comments on one trailer or lyric video within ~20 minutes, ~15-25 s apart, each from a different
-- freshly made account with YouTube's auto-generated handle (@AkYadav-j7l, @BkYadav-y5l, @Minu-z6d), each a short
-- generic compliment. The promotional check judges one comment at a time, so most of them passed as genuine.
-- A burst is a 15-minute window with 8+ distinct authors of whom 80%+ have an auto-generated handle (@Name-x9z).
-- Volume alone never counts: big films' videos get far denser organic bursts (Vrushakarma's review, 50 authors in
-- 15 min), but from mixed handles (0-45% auto-generated, at most 63% on 8 comments, Appa Kutty). Checked over every
-- collected video on 2026-12-07: it matched the 4 Pizza Boys videos, Many Many Happy Returns' trailer and 2 tiny
-- trailers (Merri Boys, Delivery Boy), and no popular film's video. Videos whose comments all carry the same second
-- (the collector's fetch time, not the posting time: 20%+ of gaps under 2 s) are skipped: their timing says nothing.
-- youtube_video_relevance: whether a YouTube video is about the film it was collected for, asked of the LLM
-- once per video by scripts/check-video-relevance.mjs (verdict yes / no / unsure; only 'no' leaves comments
-- out). Added 2026-12-07: generic titles pull in other works' videos (Father: an essay on The Father (2020);
-- High: Elton John; Train: Unstoppable), and the per-comment classification was inconsistent within a video.
CREATE TABLE IF NOT EXISTS youtube_video_relevance (
  video_id text NOT NULL,
  entity_id bigint NOT NULL,
  verdict text NOT NULL CHECK (verdict IN ('yes', 'no', 'unsure')),
  reason text,
  checked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (video_id, entity_id)
);
-- manual = a verdict set by hand (an LLM mistake corrected); the script never overwrites it
ALTER TABLE youtube_video_relevance ADD COLUMN IF NOT EXISTS manual boolean NOT NULL DEFAULT false;

DROP MATERIALIZED VIEW IF EXISTS youtube_comment_bursts;
CREATE MATERIALIZED VIEW youtube_comment_bursts AS
WITH c AS (
  SELECT DISTINCT ON (video_id, author, published_at) video_id, author, published_at
  FROM youtube_comments WHERE published_at IS NOT NULL AND author IS NOT NULL
  ORDER BY video_id, author, published_at
), g AS (
  SELECT c.*,
    published_at - lag(published_at) OVER (PARTITION BY video_id ORDER BY published_at) < interval '2 seconds' AS same_second,
    -- an author is counted once per video, at their first comment
    (row_number() OVER (PARTITION BY video_id, author ORDER BY published_at) = 1)::int AS new_author
  FROM c
), timed AS (
  SELECT video_id FROM g GROUP BY 1 HAVING count(*) FILTER (WHERE same_second) < 0.2 * count(*)
), win AS (
  SELECT video_id, published_at AS t0,
    sum(new_author) OVER w AS authors,
    sum(new_author * (author ~ '^@[A-Za-z]+-[a-z0-9]{3,6}$')::int) OVER w AS generated
  FROM g JOIN timed USING (video_id)
  WINDOW w AS (PARTITION BY video_id ORDER BY published_at RANGE BETWEEN CURRENT ROW AND interval '15 minutes' FOLLOWING)
)
SELECT DISTINCT y.id
FROM win JOIN youtube_comments y ON y.video_id = win.video_id AND y.published_at BETWEEN win.t0 AND win.t0 + interval '15 minutes'
WHERE win.authors >= 8 AND win.generated >= 0.8 * win.authors;
CREATE UNIQUE INDEX ON youtube_comment_bursts (id);

-- x_post_waves: X posts in a coordinated campaign wave. Found 2026-12-09 on Rayavalasa: paid fan accounts post
-- in waves around each promo event (song, trailer, pre-release event), each post worded differently but with
-- the same ending ("... #Rayavalasa releasing on Dec 11th <link>") or the same song/campaign hashtag, 10-50
-- accounts within minutes to hours. The promotional check judges one post at a time and passed many as genuine;
-- the same accounts turn up in other films' waves (Bhogi, Mysaa, ENE Repeat). A group is the film's X posts
-- that share either
--   * an ending: the last 4 words (links, emoji and punctuation dropped), at least 3 of them real words, in a
--     post of 6+ words, or
--   * the same set of hashtags once the film's bare hashtags are taken out. A bare hashtag is any tracked film's
--     name or keyword (#vrushakarma, #lakshmiputra, #ene, #om, #rayavalasaprereleaseevent) or a tag in 15%+ of a
--     film's X posts (#aot, #ene2, #dhanush on O.M.): organic viewers use these as much as paid accounts do, so
--     they never make a group (the user asked for this: they would drop genuine posts).
-- It is a wave when 10+ accounts post it and
--   * an ending: within 3 hours, with 90%+ of the posts in one sentiment or half already left out as promotion
--   * hashtags: within 15 minutes with 90%+ in one sentiment, or before release within 3 hours with 90%+ in one
--     sentiment and half already left out as promotion.
-- After release only the first two hashtag/ending rules apply, so a burst of real reviews tagging the star
-- (#nagachaitanya, #dulquersalmaan on release day, mixed sentiment) is never a wave. Checked over every film on
-- 2026-12-09: it caught the Rayavalasa song and pre-release event waves, #OMBlockBuster's templated reviews
-- ("Dhanush is brilliant, Mammootty is pure class, and Sai Pallavi is..."), the ENE Repeat "Vishwak is back"
-- wave, retweet floods of one news page's post (Itllu Arjuna), and no film's bare-hashtag talk.
-- Two steps (signatures, then windows) because one query planned the self-join badly (minutes, not seconds).
CREATE EXTENSION IF NOT EXISTS pg_trgm;
DROP MATERIALIZED VIEW IF EXISTS x_post_waves;
DROP MATERIALIZED VIEW IF EXISTS x_post_signatures;
CREATE MATERIALIZED VIEW x_post_signatures AS
WITH p AS (
  SELECT me.managed_entity_id AS film, x.id, m.post_date AS t, m.post_date < e.release_date AS pre, m.sentiment, lower(coalesce(x.author_username, m.author)) AS who,
    (x.is_promotional OR x.author_type = 'official_studio' OR x.content_intent IN ('official_promo', 'fan_amplified_promo',
      'news_press_coverage', 'trade_box_office_update', 'box_office_commercial', 'ticket_merch_marketplace')) AS promo,
    regexp_split_to_array(trim(regexp_replace(regexp_replace(lower(m.content), 'https?://\S+', ' ', 'g'), '[^[:alnum:]#\s]+', ' ', 'g')), '\s+') AS toks,
    ARRAY(SELECT DISTINCT h[1] FROM regexp_matches(lower(m.content), '#([[:alnum:]_]+)', 'g') h) AS tags
  FROM mentions m JOIN mention_entities me ON me.mention_id = m.id JOIN managed_entities e ON e.id = me.managed_entity_id JOIN x_posts x ON x.id = m.post_id
  WHERE m.platform = 'X' AND x.content_intent IS DISTINCT FROM 'irrelevant'
), names AS (
  SELECT DISTINCT n FROM (SELECT regexp_replace(lower(name), '[^[:alnum:]]+', '', 'g') FROM managed_entities
    UNION SELECT regexp_replace(lower(keyword), '[^[:alnum:]]+', '', 'g') FROM entity_keywords) x(n) WHERE length(n) >= 2
), common AS (
  -- tags in 15%+ of the film's X posts (#aot, #ene2, #dhanush on O.M.) and tags containing its name or keyword
  SELECT DISTINCT pt.tag FROM (SELECT film, unnest(tags) AS tag FROM p) pt JOIN (SELECT film, count(*) AS n FROM p GROUP BY 1) f ON f.film = pt.film
  GROUP BY pt.film, pt.tag, f.n HAVING count(*) >= 0.15 * f.n
  UNION
  SELECT pt.tag FROM (SELECT DISTINCT unnest(tags) AS tag FROM p) pt
  WHERE EXISTS (SELECT 1 FROM names WHERE (length(names.n) >= 4 AND (position(names.n IN pt.tag) > 0 OR similarity(names.n, pt.tag) >= 0.6)) OR position(pt.tag IN names.n) = 1)
), s AS (
  SELECT film, id, t, pre, sentiment, who, promo, 'end' AS kind, 'end:' || array_to_string(toks[cardinality(toks) - 3:], ' ') AS sig
  FROM p WHERE cardinality(toks) >= 6
    AND (SELECT count(*) FROM unnest(toks[cardinality(toks) - 3:]) w WHERE w !~ '^#' AND w ~ '[[:alpha:]]') >= 3
  UNION ALL
  SELECT film, id, t, pre, sentiment, who, promo, 'tags', 'tags:' || own.sig FROM p
  JOIN (SELECT pt.id, pt.film, string_agg(pt.tag, ' ' ORDER BY pt.tag) AS sig
        FROM (SELECT id, film, unnest(tags) AS tag FROM p) pt LEFT JOIN common c ON c.tag = pt.tag
        WHERE c.tag IS NULL GROUP BY 1, 2) own USING (id, film)
)
SELECT * FROM s;
CREATE INDEX ON x_post_signatures (film, sig, t);
CREATE MATERIALIZED VIEW x_post_waves AS
WITH w AS (
  SELECT a.film, a.sig, a.kind, a.t AS t0, span, a.pre,
    count(DISTINCT b.who) AS authors,
    greatest(avg((b.sentiment = 'POSITIVE')::int), avg((b.sentiment = 'NEGATIVE')::int), avg((b.sentiment = 'NEUTRAL')::int)) AS same,
    avg(b.promo::int) AS promo
  FROM x_post_signatures a CROSS JOIN (VALUES (interval '15 minutes'), (interval '3 hours')) v(span)
  JOIN x_post_signatures b ON b.film = a.film AND b.sig = a.sig AND b.t >= a.t AND b.t < a.t + span
  GROUP BY 1, 2, 3, 4, 5, 6
), waves AS (
  SELECT *, NOT (kind = 'end' OR span = '15 minutes') AS pre_only FROM w WHERE authors >= 10 AND (
       (kind = 'end'  AND span = '3 hours' AND (same >= 0.9 OR promo >= 0.5))
    OR (kind = 'tags' AND span = '15 minutes' AND same >= 0.9)
    OR (kind = 'tags' AND span = '3 hours' AND same >= 0.9 AND promo >= 0.5 AND pre))
)
SELECT DISTINCT s.id FROM waves JOIN x_post_signatures s ON s.film = waves.film AND s.sig = waves.sig
  AND s.t >= waves.t0 AND s.t < waves.t0 + waves.span AND (s.pre OR NOT waves.pre_only);
CREATE UNIQUE INDEX ON x_post_waves (id);

CREATE VIEW mention_signals AS
SELECT m.id AS mention_id,
  CASE
    WHEN r.content_intent = 'irrelevant' THEN 'irrelevant'
    WHEN m.platform = 'YOUTUBE' AND EXISTS (
      SELECT 1 FROM youtube_comments y
      JOIN youtube_video_relevance v ON v.video_id = y.video_id AND v.verdict = 'no'
      JOIN mention_entities me ON me.mention_id = m.id AND me.managed_entity_id = v.entity_id
      WHERE y.id = m.post_id) THEN 'irrelevant'
    WHEN r.is_promotional THEN 'promotional'
    WHEN r.author_type = 'official_studio' THEN 'promotional'
    -- A YouTube comment that the YouTube promotional check (pass promo_yt_v3, which judges the comment itself and
    -- flags only marketing copy) cleared is not excluded on the classification's 'fan_amplified_promo' alone:
    -- that tag fired on ordinary trailer reactions ("Superb", "Vijay Kumar is underrated", "Finally Imman is
    -- back"), ~2.5K comments across the catalog when checked 2026-12-09. Bursts and the other intents still apply.
    WHEN r.content_intent IN ('official_promo', 'fan_amplified_promo', 'news_press_coverage',
                              'trade_box_office_update', 'box_office_commercial', 'ticket_merch_marketplace')
         AND NOT (r.content_intent = 'fan_amplified_promo' AND r.yt_promo_checked) THEN 'promotional'
    WHEN m.platform = 'INSTAGRAM' AND (SELECT count(*) FROM regexp_matches(m.content, '@[A-Za-z0-9_.]+', 'g')) >= 3 THEN 'promotional'
    WHEN m.platform = 'YOUTUBE' AND EXISTS (SELECT 1 FROM youtube_comment_bursts b WHERE b.id = m.post_id) THEN 'promotional'
    WHEN m.platform = 'X' AND EXISTS (SELECT 1 FROM x_post_waves w WHERE w.id = m.post_id) THEN 'promotional'
  END AS excluded_as,
  left(regexp_replace(regexp_replace(lower(coalesce(m.content, '')), '(https?://\S+|[@#]\S+)', '', 'g'), '[^[:alpha:]]+', '', 'g'), 80) AS caption_key,
  -- who posted it, one key per account: the Whistle is listed once enough different people post (score.ts).
  -- On X `author` is the display name, which many accounts share ("." or an emoji), so the @username is used.
  lower(m.platform) || ':' || lower(coalesce(r.username, m.author, m.post_id)) AS person
FROM mentions m
LEFT JOIN (
  SELECT 'X' AS platform, id, is_promotional, author_type, content_intent, false AS yt_promo_checked, author_username AS username FROM x_posts
  UNION ALL SELECT 'INSTAGRAM', id, is_promotional, author_type, content_intent, false, NULL FROM instagram_posts
  UNION ALL SELECT 'YOUTUBE', id, is_promotional, author_type, content_intent,
    'promo_yt_v3' = ANY(sentiment_passes), NULL FROM youtube_comments
  UNION ALL SELECT 'REDDIT', id, is_promotional, author_type, content_intent, false, NULL FROM reddit_posts
) r ON r.platform = m.platform AND r.id = m.post_id;
COMMIT;
