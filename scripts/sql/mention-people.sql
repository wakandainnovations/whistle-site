-- mention_people: who posted each film's genuine posts, kept after the posts themselves are deleted.
-- Run by scripts/sync-aura.mjs after mention-signals.sql, every sync, when the archive tables exist.
--
-- The Whistle is listed once enough different people have posted genuine posts about the film (src/lib/score.ts
-- minGenuinePeople), not posts: one fan can post 20 times, and a campaign is many posts by few accounts.
-- AuraDataCopierService deletes posts older than 28 days and archives only counts (mention_daily_archive),
-- so this table snapshots each genuine post's account: rows for posts still in `mentions` are rebuilt every
-- sync (a post later found to be promotion leaves), rows for deleted posts stay as they were when deleted.
-- Genuine = what screenedCounts counts: not left out by mention_signals, and the first copy of a caption.
--
-- Posts deleted before this table existed have no account on record. mention_people_meta 'since' is the day of
-- the oldest post still in `mentions` when it was made: the sync counts each genuine post archived for an earlier
-- day as one person (an upper bound). The part of that day deleted before then is not counted at all (a few
-- posts), so a later deletion from that day is never counted twice.
BEGIN;
SET LOCAL client_min_messages = warning;
CREATE TABLE IF NOT EXISTS mention_people (
  entity_id bigint NOT NULL,
  mention_id bigint NOT NULL,
  person text NOT NULL,
  day date NOT NULL, -- the post's day in India time, as mentions.post_date
  PRIMARY KEY (entity_id, mention_id)
);
CREATE INDEX IF NOT EXISTS mention_people_person ON mention_people (entity_id, person);
CREATE TABLE IF NOT EXISTS mention_people_meta (key text PRIMARY KEY, value text NOT NULL);
INSERT INTO mention_people_meta SELECT 'since', min(post_date)::date::text FROM mentions ON CONFLICT (key) DO NOTHING;

DELETE FROM mention_people p WHERE EXISTS (SELECT 1 FROM mentions m WHERE m.id = p.mention_id);
INSERT INTO mention_people (entity_id, mention_id, person, day)
SELECT entity_id, mention_id, person, day FROM (
  SELECT me.managed_entity_id AS entity_id, m.id AS mention_id, s.person, m.post_date::date AS day, s.excluded_as,
    row_number() OVER (PARTITION BY me.managed_entity_id,
                         CASE WHEN length(s.caption_key) >= 30 THEN s.caption_key ELSE m.id::text END
                       ORDER BY m.post_date, m.id) AS copy_no,
    length(s.caption_key) >= 30 AND EXISTS (SELECT 1 FROM mention_caption_archive a
      WHERE a.entity_id = me.managed_entity_id AND a.caption_key = s.caption_key) AS archived_copy
  FROM mention_entities me JOIN mentions m ON m.id = me.mention_id JOIN mention_signals s ON s.mention_id = m.id
) g
WHERE excluded_as IS NULL AND copy_no = 1 AND NOT archived_copy;
COMMIT;
