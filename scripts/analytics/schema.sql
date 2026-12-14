-- Whistle site analytics. Applied automatically by scripts/analytics/server.mjs on start (idempotent),
-- or by hand: psql -d whistle_analytics -f scripts/analytics/schema.sql
--
-- A visitor is an anonymous random id kept in the first-party `wid` cookie (no login, like IMDb).
-- Browsers that send Global Privacy Control / Do Not Track get no cookie; their events have visitor_id NULL.

-- One row per anonymous visitor (humans only: bots never get a row).
CREATE TABLE IF NOT EXISTS web_visitors (
  visitor_id     uuid PRIMARY KEY,
  first_seen     timestamptz NOT NULL,
  last_seen      timestamptz NOT NULL,
  visits         integer     NOT NULL DEFAULT 1,  -- sessions: a new one starts after 30 min idle
  page_views     integer     NOT NULL DEFAULT 0,
  first_path     text,
  first_referrer text,
  user_agent     text,
  device         text,                            -- mobile | tablet | desktop
  country        text                             -- from Cloudflare's CF-IPCountry
);
CREATE INDEX IF NOT EXISTS web_visitors_first_seen ON web_visitors (first_seen);
CREATE INDEX IF NOT EXISTS web_visitors_last_seen  ON web_visitors (last_seen);

-- One row per tracked hit.
--   page : an HTML page load (logged by the proxy)
--   api  : a data endpoint: /data/*.json, /badge/*.svg, /sitemap.xml, robots.txt (logged by the proxy)
--   view : an in-page view change without a reload, e.g. a films filter (sent by the page's beacon)
--   ui   : a click on a tracked control, e.g. the race's "Coming soon" tab (sent by the beacon)
--   time : seconds a page was visible, in duration_ms, sent by the beacon when the tab is hidden or closed
CREATE TABLE IF NOT EXISTS web_events (
  id             bigserial   PRIMARY KEY,
  ts             timestamptz NOT NULL DEFAULT now(),
  visitor_id     uuid,
  is_new_visitor boolean     NOT NULL DEFAULT false, -- the cookie was issued on this request
  kind           text        NOT NULL CHECK (kind IN ('page', 'api', 'view', 'ui', 'time')),
  method         text,
  path           text        NOT NULL,              -- without the query string
  query          text,
  route          text        NOT NULL,              -- path pattern, e.g. /films/[slug]
  label          text,                              -- for ui events: control=value
  status         integer,
  duration_ms    integer,
  referrer       text,
  user_agent     text,
  device         text,
  is_bot         boolean     NOT NULL DEFAULT false,
  country        text,
  ip_hash        text                               -- salted SHA-256 of the IP, never the IP itself
);
-- Older tables were created before 'time' existed.
ALTER TABLE web_events DROP CONSTRAINT IF EXISTS web_events_kind_check;
ALTER TABLE web_events ADD CONSTRAINT web_events_kind_check CHECK (kind IN ('page', 'api', 'view', 'ui', 'time')) NOT VALID;
CREATE INDEX IF NOT EXISTS web_events_ts         ON web_events (ts);
CREATE INDEX IF NOT EXISTS web_events_kind_ts    ON web_events (kind, ts);
CREATE INDEX IF NOT EXISTS web_events_visitor_ts ON web_events (visitor_id, ts);

-- Handy views for psql. Humans only; pages that loaded fine.
CREATE OR REPLACE VIEW web_daily AS
SELECT e.day,
       count(*) FILTER (WHERE e.kind = 'page')                               AS page_views,
       count(DISTINCT e.visitor_id)                                          AS visitors,
       count(DISTINCT e.visitor_id) FILTER (WHERE v.first_seen >= e.day)     AS new_visitors,
       count(DISTINCT e.visitor_id) FILTER (WHERE v.first_seen <  e.day)     AS returning_visitors
FROM (SELECT date_trunc('day', ts) AS day, kind, visitor_id FROM web_events
      WHERE NOT is_bot AND kind IN ('page', 'view', 'ui')) e
LEFT JOIN web_visitors v ON v.visitor_id = e.visitor_id
GROUP BY e.day
ORDER BY e.day DESC;

CREATE OR REPLACE VIEW web_top_pages AS
SELECT path, count(*) AS views, count(DISTINCT visitor_id) AS visitors, max(ts) AS last_viewed
FROM web_events
WHERE kind = 'page' AND NOT is_bot AND status < 400
GROUP BY path
ORDER BY views DESC;

CREATE OR REPLACE VIEW web_api_usage AS
SELECT route,
       count(*)                                                     AS calls,
       count(DISTINCT coalesce(visitor_id::text, ip_hash))          AS callers,
       count(*) FILTER (WHERE is_bot)                               AS bot_calls,
       max(ts)                                                      AS last_called
FROM web_events
WHERE kind = 'api'
GROUP BY route
ORDER BY calls DESC;
