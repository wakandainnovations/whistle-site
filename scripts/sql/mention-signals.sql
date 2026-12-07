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
    WHEN r.content_intent IN ('official_promo', 'fan_amplified_promo', 'news_press_coverage',
                              'trade_box_office_update', 'box_office_commercial', 'ticket_merch_marketplace') THEN 'promotional'
    WHEN m.platform = 'INSTAGRAM' AND (SELECT count(*) FROM regexp_matches(m.content, '@[A-Za-z0-9_.]+', 'g')) >= 3 THEN 'promotional'
    WHEN m.platform = 'YOUTUBE' AND EXISTS (SELECT 1 FROM youtube_comment_bursts b WHERE b.id = m.post_id) THEN 'promotional'
  END AS excluded_as,
  left(regexp_replace(regexp_replace(lower(coalesce(m.content, '')), '(https?://\S+|[@#]\S+)', '', 'g'), '[^[:alpha:]]+', '', 'g'), 80) AS caption_key
FROM mentions m
LEFT JOIN (
  SELECT 'X' AS platform, id, is_promotional, author_type, content_intent FROM x_posts
  UNION ALL SELECT 'INSTAGRAM', id, is_promotional, author_type, content_intent FROM instagram_posts
  UNION ALL SELECT 'YOUTUBE', id, is_promotional, author_type, content_intent FROM youtube_comments
  UNION ALL SELECT 'REDDIT', id, is_promotional, author_type, content_intent FROM reddit_posts
) r ON r.platform = m.platform AND r.id = m.post_id;
COMMIT;
