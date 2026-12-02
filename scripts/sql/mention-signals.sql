-- mention_signals: per mention, whether the Whistle Score leaves it out and the key copies of one caption share.
-- Applied by scripts/sync-aura.mjs before every sync (dropped and re-created, so edits here go live on the next sync).
--
-- excluded_as = 'promotional' when the post is not a viewer's own reaction (the Race page promise: "genuine user
-- review posts, excluding promotion, news and media review, film's own team and box office tracker posts"):
--   * is_promotional, set by AuraSentimentAnalyser's promotional check (prompt.promotional.movie, pass promo_v2)
--   * the author is the film's studio/team (author_type official_studio)
--   * the post is promotion, news, box office or ticket talk (content_intent from the analyser's classification)
--   * an Instagram caption tagging 3+ accounts (paid collab posts tag the cast, crew and production house)
-- excluded_as = 'irrelevant' when the analyser's classification says the post isn't about the film at all
-- (content_intent 'irrelevant'): generic titles (Train, Mr. Jack, Father, Pizza Boys, "AOT") match everyday
-- posts. Since 2026-12-02 AuraSentimentAnalyser (invalidateIrrelevant) sets these posts' score to 0 and removes
-- them from mentions itself, so this is a safety net for a post copied before that ran. topic_category alone is
-- not used: about half of the posts tagged irrelevant only there are real ones ("#AakasamLoOkaTara Chudandi").
-- Checked first, so an off-topic post is reported as off-topic even if it also looks promotional.
-- caption_key: lower-cased text without links, @handles, #tags, digits, emoji or punctuation. Meme pages paste one
-- caption with different emoji, so copies share it; the sync counts each caption once per film (when 30+ letters).
BEGIN;
DROP VIEW IF EXISTS mention_signals;
CREATE VIEW mention_signals AS
SELECT m.id AS mention_id,
  CASE
    WHEN r.content_intent = 'irrelevant' THEN 'irrelevant'
    WHEN r.is_promotional THEN 'promotional'
    WHEN r.author_type = 'official_studio' THEN 'promotional'
    WHEN r.content_intent IN ('official_promo', 'fan_amplified_promo', 'news_press_coverage',
                              'trade_box_office_update', 'box_office_commercial', 'ticket_merch_marketplace') THEN 'promotional'
    WHEN m.platform = 'INSTAGRAM' AND (SELECT count(*) FROM regexp_matches(m.content, '@[A-Za-z0-9_.]+', 'g')) >= 3 THEN 'promotional'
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
