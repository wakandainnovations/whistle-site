// Whistle analytics: a small reverse proxy that sits in front of the static site.
//
//   Cloudflare Tunnel -> this server (ANALYTICS_PORT, 4322) -> `astro preview` (ANALYTICS_UPSTREAM, 127.0.0.1:4323)
//
// What it does:
//   - gives every browser an anonymous visitor id in a first-party cookie (`wid`, ~13 months), no login needed;
//     browsers sending Global Privacy Control or Do Not Track get no cookie
//   - logs HTML page loads (kind 'page') and data endpoint hits (kind 'api') to Postgres
//   - accepts beacons from the pages at POST /_w/e for in-page view changes and control clicks ('view', 'ui')
//   - serves the admin dashboard at /admin/analytics (HTTP Basic auth, user `admin`, ANALYTICS_ADMIN_PASSWORD)
//
// Writes are batched every 2 s and never hold up a response; if Postgres is down the site keeps working and
// events are buffered (up to 20k) until it comes back.
//
// Run: node --env-file-if-exists=.env scripts/analytics/server.mjs   (launchd job: scripts/install-analytics.sh)

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.ANALYTICS_PORT ?? 4322);
const UPSTREAM = new URL(process.env.ANALYTICS_UPSTREAM ?? 'http://127.0.0.1:4323');
const DB_URL = process.env.ANALYTICS_DATABASE_URL ?? 'postgres:///whistle_analytics';
const ADMIN_PASSWORD = process.env.ANALYTICS_ADMIN_PASSWORD ?? '';
const IP_SALT = process.env.ANALYTICS_IP_SALT ?? '';
const TZ = process.env.ANALYTICS_TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone; // day buckets in the dashboard

const COOKIE = 'wid';
const COOKIE_MAX_AGE = 400 * 24 * 3600; // browsers cap cookie lifetime at 400 days
const SESSION_GAP_MS = 30 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const BOT_RE = /bot|crawl|spider|slurp|scrape|facebookexternalhit|meta-externalagent|embedly|preview|curl|wget|python|node-fetch|undici|axios|go-http|java\/|okhttp|httpclient|headless|lighthouse|pagespeed|monitor|uptime|pingdom|ahrefs|semrush|mj12|petal|yandex|baidu|bytespider|gptbot|claude|perplexity|whatsapp|telegram|discord|slack|skype|linkedin|pinterest|vkshare|applebot|feedfetcher|postman|insomnia/i;

// ---------- request classification ----------

const API_RE = /^\/(data\/|badge\/|sitemap\.xml$|robots\.txt$|rss\.xml$|feed)/;
const SKIP_RE = /^\/(_astro\/|_w\/|admin\/|@|node_modules\/)/;

function routeOf(p) {
  if (/^\/films\/[^/]+$/.test(p)) return '/films/[slug]';
  if (/^\/badge\/[^/]+\.svg$/.test(p)) return '/badge/[slug].svg';
  return p;
}

function normPath(p) {
  let out = p;
  try { out = decodeURIComponent(p); } catch {}
  if (out.length > 1) out = out.replace(/\/+$/, '');
  return out.slice(0, 300) || '/';
}

function deviceOf(ua) {
  if (!ua) return null;
  if (/iPad|Tablet|PlayBook|Silk|(Android(?!.*Mobile))/i.test(ua)) return 'tablet';
  if (/Mobi|iPhone|iPod|Android|Opera Mini|IEMobile/i.test(ua)) return 'mobile';
  return 'desktop';
}

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function clientIp(req) {
  return req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() || req.socket.remoteAddress;
}

const ipHash = (ip) => (ip ? crypto.createHash('sha256').update(IP_SALT + ip).digest('hex').slice(0, 32) : null);
const optedOut = (req) => req.headers['sec-gpc'] === '1' || req.headers.dnt === '1';
const isHttps = (req) => req.headers['x-forwarded-proto'] === 'https' || String(req.headers['cf-visitor'] ?? '').includes('https');

// The visitor id on this request, or a new one (and the Set-Cookie to send) when it has none.
function visitorFor(req, { mint }) {
  if (optedOut(req)) return { id: null, isNew: false, setCookie: null };
  const existing = parseCookies(req.headers.cookie)[COOKIE];
  if (existing && UUID_RE.test(existing)) return { id: existing, isNew: false, setCookie: null };
  if (!mint) return { id: null, isNew: false, setCookie: null };
  const id = crypto.randomUUID();
  const setCookie = `${COOKIE}=${id}; Path=/; Max-Age=${COOKIE_MAX_AGE}; SameSite=Lax; HttpOnly${isHttps(req) ? '; Secure' : ''}`;
  return { id, isNew: true, setCookie };
}

function baseEvent(req, visitor) {
  const ua = String(req.headers['user-agent'] ?? '').slice(0, 400);
  return {
    ts: new Date(),
    visitor_id: visitor.id,
    is_new_visitor: visitor.isNew,
    user_agent: ua || null,
    device: deviceOf(ua),
    is_bot: !ua || BOT_RE.test(ua),
    country: req.headers['cf-ipcountry'] ? String(req.headers['cf-ipcountry']).slice(0, 8) : null,
    ip_hash: ipHash(clientIp(req)),
  };
}

// ---------- batched writes ----------

const pool = new pg.Pool({ connectionString: DB_URL, max: 4, options: `-c timezone=${TZ}` });
pool.on('error', (e) => console.error('[analytics] pg pool error:', e.message));
let queue = [];
let flushing = false;
const MAX_QUEUE = 20000;

function record(ev) {
  if (queue.length >= MAX_QUEUE) queue.shift();
  queue.push(ev);
}

const EVENT_COLS = ['ts', 'visitor_id', 'is_new_visitor', 'kind', 'method', 'path', 'query', 'route', 'label', 'status',
  'duration_ms', 'referrer', 'user_agent', 'device', 'is_bot', 'country', 'ip_hash'];

async function flush() {
  if (flushing || queue.length === 0) return;
  flushing = true;
  const batch = queue.splice(0, 500);
  const client = await pool.connect().catch((e) => { console.error('[analytics] db connect failed:', e.message); return null; });
  if (!client) { queue.unshift(...batch); flushing = false; return; }
  try {
    await client.query('BEGIN');
    const values = [];
    const rows = batch.map((ev) => `(${EVENT_COLS.map((c) => { values.push(ev[c] ?? null); return `$${values.length}`; }).join(',')})`);
    await client.query(`INSERT INTO web_events (${EVENT_COLS.join(',')}) VALUES ${rows.join(',')}`, values);

    // Fold human events into web_visitors, one upsert per visitor in this batch.
    const byVisitor = new Map();
    for (const ev of batch) {
      if (!ev.visitor_id || ev.is_bot || ev.kind === 'api' || ev.kind === 'time') continue; // time reports aren't visits
      const v = byVisitor.get(ev.visitor_id);
      if (!v) byVisitor.set(ev.visitor_id, { first: ev, last: ev, pages: ev.kind === 'page' ? 1 : 0 });
      else { v.last = ev; if (ev.kind === 'page') v.pages++; }
    }
    for (const [id, { first, last, pages }] of byVisitor) {
      await client.query(
        `INSERT INTO web_visitors (visitor_id, first_seen, last_seen, visits, page_views, first_path, first_referrer, user_agent, device, country)
         VALUES ($1, $2, $3, 1, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (visitor_id) DO UPDATE SET
           visits     = web_visitors.visits + CASE WHEN $2::timestamptz - web_visitors.last_seen > $10::interval THEN 1 ELSE 0 END,
           last_seen  = GREATEST(web_visitors.last_seen, $3),
           page_views = web_visitors.page_views + $4,
           user_agent = coalesce($7, web_visitors.user_agent),
           device     = coalesce($8, web_visitors.device),
           country    = coalesce($9, web_visitors.country)`,
        [id, first.ts, last.ts, pages, first.path + (first.query ? `?${first.query}` : ''), first.referrer, last.user_agent,
          last.device, last.country, `${SESSION_GAP_MS / 1000} seconds`],
      );
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error(`[analytics] dropped a batch of ${batch.length} event(s):`, e.message);
  } finally {
    client.release();
    flushing = false;
  }
}
setInterval(flush, 2000).unref();

// Retention: the privacy policy promises visit records go after 400 days.
const RETENTION_DAYS = Number(process.env.ANALYTICS_RETENTION_DAYS ?? 400);
async function purge() {
  try {
    const ev = await pool.query(`DELETE FROM web_events WHERE ts < now() - make_interval(days => $1)`, [RETENTION_DAYS]);
    const vi = await pool.query(`DELETE FROM web_visitors WHERE last_seen < now() - make_interval(days => $1)`, [RETENTION_DAYS]);
    if (ev.rowCount || vi.rowCount) console.log(`[analytics] purged ${ev.rowCount} event(s), ${vi.rowCount} visitor(s) older than ${RETENTION_DAYS} days`);
  } catch (e) { console.error('[analytics] purge failed:', e.message); }
}
setInterval(purge, 6 * 3600 * 1000).unref();

async function ensureSchema() {
  try {
    await pool.query(fs.readFileSync(path.join(here, 'schema.sql'), 'utf8'));
    console.log('[analytics] schema ready');
  } catch (e) {
    console.error('[analytics] could not apply schema (will keep retrying writes):', e.message);
  }
}

// ---------- the proxy ----------

function proxy(req, res) {
  const started = Date.now();
  const url = new URL(req.url, 'http://x');
  const p = normPath(url.pathname);
  const prefetch = /prefetch|prerender/i.test(String(req.headers['sec-purpose'] ?? req.headers.purpose ?? ''));
  const trackable = req.method === 'GET' && !prefetch && !SKIP_RE.test(url.pathname);

  const up = http.request({
    host: UPSTREAM.hostname, port: UPSTREAM.port, method: req.method, path: req.url,
    headers: { ...req.headers, 'x-forwarded-for': clientIp(req) },
  }, (upRes) => {
    const type = String(upRes.headers['content-type'] ?? '');
    const kind = !trackable ? null : API_RE.test(p) ? 'api' : type.includes('text/html') ? 'page' : null;
    const headers = { ...upRes.headers };
    let visitor = { id: null, isNew: false, setCookie: null };
    if (kind) {
      const ua = String(req.headers['user-agent'] ?? '');
      visitor = visitorFor(req, { mint: kind === 'page' && !!ua && !BOT_RE.test(ua) }); // bots don't keep cookies anyway
      if (visitor.setCookie) headers['set-cookie'] = [...[headers['set-cookie'] ?? []].flat(), visitor.setCookie];
    }
    res.writeHead(upRes.statusCode ?? 502, headers);
    upRes.pipe(res);
    if (kind) {
      res.on('finish', () => record({
        ...baseEvent(req, visitor), kind, method: req.method, path: p, query: url.search.slice(1, 500) || null,
        route: routeOf(p), status: upRes.statusCode, duration_ms: Date.now() - started,
        referrer: req.headers.referer ? String(req.headers.referer).slice(0, 500) : null,
      }));
    }
  });
  up.on('error', (e) => {
    console.error('[analytics] upstream error:', e.message);
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
    res.end('Whistle is restarting, try again in a moment.');
  });
  req.pipe(up);
}

// ---------- beacon: POST /_w/e  {k: 'view'|'ui', p: '/films?lang=Tamil', l?: 'show=upcoming'} ----------

function beacon(req, res) {
  const done = () => { res.writeHead(204, { 'cache-control': 'no-store' }); res.end(); };
  if (req.method !== 'POST') return done();
  const origin = req.headers.origin;
  let sameOrigin = true;
  try { sameOrigin = !origin || new URL(origin).host === req.headers.host; } catch { sameOrigin = false; }
  if (!sameOrigin) return done(); // only our own pages
  let body = '';
  req.on('data', (c) => { body += c; if (body.length > 2048) req.destroy(); });
  req.on('end', () => {
    done();
    let msg;
    try { msg = JSON.parse(body); } catch { return; }
    if (!msg || !['view', 'ui', 'time'].includes(msg.k) || typeof msg.p !== 'string' || !msg.p.startsWith('/')) return;
    // 'time': seconds the page was visible, sent when the tab is hidden or closed (maybe in several pieces)
    const secs = msg.k === 'time' ? Number(msg.l) : null;
    if (msg.k === 'time' && !(secs > 0 && secs <= 6 * 3600)) return;
    const u = new URL(msg.p.slice(0, 500), 'http://x');
    const p = normPath(u.pathname);
    record({
      ...baseEvent(req, visitorFor(req, { mint: false })), kind: msg.k, method: null, path: p,
      query: u.search.slice(1) || null, route: routeOf(p),
      label: msg.k !== 'time' && typeof msg.l === 'string' ? msg.l.slice(0, 120) : null, status: null,
      duration_ms: secs == null ? null : Math.round(secs * 1000),
      referrer: null,
    });
  });
}

// ---------- admin dashboard ----------

function authorised(req) {
  if (!ADMIN_PASSWORD) return false;
  const m = /^Basic (.+)$/.exec(req.headers.authorization ?? '');
  if (!m) return false;
  const [user, ...rest] = Buffer.from(m[1], 'base64').toString().split(':');
  const given = crypto.createHash('sha256').update(rest.join(':')).digest();
  const want = crypto.createHash('sha256').update(ADMIN_PASSWORD).digest();
  return user === 'admin' && crypto.timingSafeEqual(given, want);
}

const HUMAN = `NOT is_bot`;
const q = async (sql, params) => (await pool.query(sql, params)).rows;

async function metrics(days, source = null, minSec = 0) {
  const since = `now() - make_interval(days => $1)`;
  const P = [days];
  const [summary] = await q(`
    SELECT
      (SELECT count(DISTINCT visitor_id) FROM web_events WHERE ts >= ${since} AND ${HUMAN} AND kind IN ('page', 'view', 'ui')) AS visitors,
      (SELECT count(*) FROM web_visitors WHERE first_seen >= ${since})                                                   AS new_visitors,
      (SELECT count(DISTINCT e.visitor_id) FROM web_events e JOIN web_visitors v USING (visitor_id)
         WHERE e.ts >= ${since} AND NOT e.is_bot AND e.kind IN ('page', 'view', 'ui') AND v.first_seen < ${since})                       AS returning_visitors,
      (SELECT count(*) FROM web_visitors WHERE last_seen >= ${since} AND visits > 1)                                     AS multi_visit_visitors,
      (SELECT count(*) FROM web_events WHERE ts >= ${since} AND ${HUMAN} AND kind = 'page')                              AS page_views,
      (SELECT count(*) FROM web_events WHERE ts >= ${since} AND ${HUMAN} AND kind = 'page' AND visitor_id IS NULL)       AS anonymous_page_views,
      (SELECT count(*) FROM web_events WHERE ts >= ${since} AND kind = 'api')                                            AS api_calls,
      (SELECT count(*) FROM web_events WHERE ts >= ${since} AND is_bot)                                                  AS bot_hits,
      (SELECT count(*) FROM web_visitors)                                                                                AS all_time_visitors`, P);

  const daily = await q(`
    WITH d AS (SELECT generate_series(date_trunc('day', ${since}), date_trunc('day', now()), '1 day') AS day),
    e AS (SELECT date_trunc('day', e.ts) AS day, e.kind, e.visitor_id, v.first_seen
          FROM web_events e LEFT JOIN web_visitors v USING (visitor_id)
          WHERE e.ts >= date_trunc('day', ${since}) AND NOT e.is_bot AND e.kind IN ('page', 'view', 'ui'))
    SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
           count(*) FILTER (WHERE e.kind = 'page')                                           AS page_views,
           count(DISTINCT e.visitor_id) FILTER (WHERE e.first_seen >= d.day)                 AS new_visitors,
           count(DISTINCT e.visitor_id) FILTER (WHERE e.first_seen <  d.day)                 AS returning_visitors
    FROM d LEFT JOIN e ON e.day = d.day GROUP BY d.day ORDER BY d.day`, P);

  const pages = await q(`
    SELECT path, count(*) AS views, count(DISTINCT visitor_id) AS visitors
    FROM web_events WHERE ts >= ${since} AND ${HUMAN} AND kind = 'page' AND status < 400
    GROUP BY path ORDER BY views DESC LIMIT 30`, P);

  const routes = await q(`
    SELECT route, count(*) AS views, count(DISTINCT visitor_id) AS visitors
    FROM web_events WHERE ts >= ${since} AND ${HUMAN} AND kind = 'page' AND status < 400
    GROUP BY route ORDER BY views DESC LIMIT 15`, P);

  const apis = await q(`
    SELECT route, count(*) AS calls, count(DISTINCT coalesce(visitor_id::text, ip_hash)) AS callers,
           count(*) FILTER (WHERE is_bot) AS bot_calls, count(*) FILTER (WHERE status >= 400) AS errors
    FROM web_events WHERE ts >= ${since} AND kind = 'api'
    GROUP BY route ORDER BY calls DESC LIMIT 20`, P);

  const apiTop = await q(`
    SELECT path, count(*) AS calls, count(DISTINCT coalesce(visitor_id::text, ip_hash)) AS callers
    FROM web_events WHERE ts >= ${since} AND kind = 'api'
    GROUP BY path ORDER BY calls DESC LIMIT 15`, P);

  const views = await q(`
    SELECT kind, coalesce(label, path || coalesce('?' || query, '')) AS what, count(*) AS times,
           count(DISTINCT visitor_id) AS visitors
    FROM web_events WHERE ts >= ${since} AND ${HUMAN} AND kind IN ('view', 'ui')
    GROUP BY 1, 2 ORDER BY times DESC LIMIT 30`, P);

  const referrers = await q(`
    SELECT coalesce(substring(referrer from '^https?://([^/]+)'), '(direct)') AS source,
           count(*) AS views, count(DISTINCT visitor_id) AS visitors
    FROM web_events WHERE ts >= ${since} AND ${HUMAN} AND kind = 'page'
      AND coalesce(substring(referrer from '^https?://([^/]+)'), '') NOT IN ('whistle.ing', 'www.whistle.ing', 'localhost:4322')
    GROUP BY 1 ORDER BY views DESC LIMIT 15`, P);

  const countries = await q(`
    SELECT coalesce(country, '?') AS country, count(DISTINCT visitor_id) AS visitors, count(*) AS views
    FROM web_events WHERE ts >= ${since} AND ${HUMAN} AND kind = 'page'
    GROUP BY 1 ORDER BY visitors DESC LIMIT 15`, P);

  const devices = await q(`
    SELECT coalesce(device, '?') AS device, count(DISTINCT visitor_id) AS visitors, count(*) AS views
    FROM web_events WHERE ts >= ${since} AND ${HUMAN} AND kind = 'page'
    GROUP BY 1 ORDER BY visitors DESC`, P);

  const bots = await q(`
    SELECT coalesce(substring(user_agent from '([A-Za-z-]*(?:bot|Bot|crawler|spider|externalhit|Preview|WhatsApp|curl|python)[A-Za-z/._-]*)'), left(coalesce(user_agent, '(no user agent)'), 40)) AS agent,
           count(*) AS hits
    FROM web_events WHERE ts >= ${since} AND is_bot
    GROUP BY 1 ORDER BY hits DESC LIMIT 12`, P);

  const visitors = await q(`
    SELECT left(visitor_id::text, 8) AS id, to_char(first_seen, 'YYYY-MM-DD HH24:MI') AS first_seen,
           to_char(last_seen, 'YYYY-MM-DD HH24:MI') AS last_seen, visits, page_views, device, country, first_path
    FROM web_visitors WHERE last_seen >= ${since}
    ORDER BY page_views DESC, last_seen DESC LIMIT 25`, P);

  const referred = await referredSessions(days, source, minSec);

  return { days, source, minSec, tz: TZ, generated: new Date().toISOString(), pending: queue.length,
    summary, daily, pages, routes, apis, apiTop, views, referrers, countries, devices, bots, visitors, referred };
}

// ---------- visitors who arrived from another website ----------
// Events are grouped into sessions per visitor (the wid cookie, or the hashed IP when there is no cookie): a session
// starts after 30 min idle or whenever a page is opened from another site, like most analytics tools count it.
// A session's source is the external host of the page that started it; sessions started directly or from our own
// pages have no source and are left out here.
const REF_HOST = `substring(referrer from '^[a-z][a-z0-9+.-]*://([^/]+)')`;
const EXTERNAL_HOST = `CASE WHEN split_part(${REF_HOST}, ':', 1) IN ('whistle.ing', 'www.whistle.ing', 'localhost', '127.0.0.1')
  THEN NULL ELSE ${REF_HOST} END`;

// Time on a page: the visible seconds the page's beacon reported ('time' events, matched to the latest load of the
// same path by the same visitor). Pages from before that beacon existed, or whose report never arrived (a killed
// mobile tab), fall back to an estimate: the wait until the visitor's next page in the same session, or their last
// click/filter change on it. The last page of a visit with neither has no time (null).
const sessionsCte = (since) => `
  ev AS (
    SELECT id, ts, kind, path, query, label, referrer, country, device, user_agent, visitor_id, duration_ms,
           coalesce(visitor_id::text, 'ip:' || ip_hash) AS who,
           CASE WHEN kind = 'page' THEN ${EXTERNAL_HOST} END AS ext
    FROM web_events
    WHERE ts >= ${since} AND NOT is_bot AND kind IN ('page', 'view', 'ui', 'time') AND (kind <> 'page' OR status < 400)
      AND (visitor_id IS NOT NULL OR ip_hash IS NOT NULL)
  ),
  keyed AS (
    SELECT id, who, path, kind, duration_ms,
           count(*) FILTER (WHERE kind = 'page') OVER (PARTITION BY who, path ORDER BY ts, id ROWS UNBOUNDED PRECEDING) AS k
    FROM ev WHERE kind IN ('page', 'time')
  ),
  measured AS (
    SELECT min(id) FILTER (WHERE kind = 'page') AS page_id, sum(duration_ms) FILTER (WHERE kind = 'time') AS ms
    FROM keyed WHERE k > 0 GROUP BY who, path, k
  ),
  marked AS (
    SELECT *, CASE WHEN lag(ts) OVER w IS NULL OR ts - lag(ts) OVER w > interval '30 minutes' OR ext IS NOT NULL
                   THEN 1 ELSE 0 END AS starts
    FROM ev WHERE kind <> 'time' WINDOW w AS (PARTITION BY who ORDER BY ts, id)
  ),
  numbered AS (
    SELECT *, sum(starts) OVER (PARTITION BY who ORDER BY ts, id ROWS UNBOUNDED PRECEDING) AS sn FROM marked
  ),
  nexts AS (
    SELECT *,
           min(ts) FILTER (WHERE kind = 'page') OVER after AS next_page,
           max(ts) OVER after                              AS last_after
    FROM numbered WINDOW after AS (PARTITION BY who, sn ORDER BY ts, id ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING)
  ),
  timed AS (
    SELECT x.*,
           CASE WHEN x.kind <> 'page' THEN NULL
                WHEN m.ms IS NOT NULL THEN round(m.ms / 1000.0, 1)
                ELSE round(extract(epoch FROM coalesce(x.next_page, x.last_after) - x.ts)::numeric, 1) END AS dwell,
           x.kind = 'page' AND m.ms IS NULL AS estimated
    FROM nexts x LEFT JOIN measured m ON m.page_id = x.id
  ),
  sess AS (
    SELECT who, sn,
           (array_agg(ext ORDER BY ts))[1]                                              AS source,
           (array_agg(referrer ORDER BY ts))[1]                                         AS referrer,
           min(ts)                                                                      AS started,
           max(ts)                                                                      AS ended,
           greatest(extract(epoch FROM max(ts) - min(ts)), coalesce(sum(dwell), 0))::int AS seconds,
           max(dwell)                                                                   AS max_dwell,
           count(*) FILTER (WHERE kind = 'page')                                        AS pages,
           count(*)                                                                     AS events,
           (array_agg(path || coalesce('?' || query, '') ORDER BY ts))[1]               AS landing,
           (array_agg(country ORDER BY ts) FILTER (WHERE country IS NOT NULL))[1]       AS country,
           (array_agg(device ORDER BY ts) FILTER (WHERE device IS NOT NULL))[1]         AS device,
           (array_agg(user_agent ORDER BY ts) FILTER (WHERE user_agent IS NOT NULL))[1] AS user_agent,
           (array_agg(visitor_id) FILTER (WHERE visitor_id IS NOT NULL))[1]             AS visitor_id
    FROM timed GROUP BY who, sn
  )`;

// source: null = every other website, '*' = every visit including direct ones, else one host.
// minSec: only visits with at least one page looked at for longer than this many seconds (0 = no filter).
async function referredSessions(days, source, minSec) {
  const since = `now() - make_interval(days => $1)`;
  const cte = `WITH ${sessionsCte(since)}`;

  // Every source, unfiltered by source, so the dashboard can offer them all.
  const sources = await q(`${cte}
    SELECT source,
           count(*)                                                        AS sessions,
           count(DISTINCT who)                                             AS visitors,
           count(*) FILTER (WHERE max_dwell > $2)                          AS stayed,
           count(*) FILTER (WHERE events = 1)                              AS bounces,
           round(avg(pages), 1)                                            AS avg_pages,
           round(avg(seconds))                                             AS avg_seconds,
           string_agg(DISTINCT country, ' ')                               AS countries,
           to_char(max(started), 'YYYY-MM-DD HH24:MI')                     AS last_arrival
    FROM sess WHERE source IS NOT NULL
    GROUP BY source ORDER BY sessions DESC, source`, [days, minSec]);

  const P = [days, source, minSec];
  const bySource = (s) => `($2::text = '*' OR (${s} IS NOT NULL AND ($2::text IS NULL OR ${s} = $2)))`;
  const filter = `${bySource('source')} AND ($3 = 0 OR max_dwell > $3)`;

  const sessions = await q(`${cte},
    picked AS (SELECT *, count(*) OVER () AS total FROM sess WHERE ${filter} ORDER BY started DESC LIMIT 200)
    SELECT left(coalesce(p.visitor_id::text, p.who), 8)                     AS id,
           p.visitor_id IS NULL                                            AS no_cookie,
           coalesce(p.source, '(direct)') AS source, p.referrer, p.landing, p.pages, p.events,
           p.country, p.device, p.user_agent, p.seconds, p.max_dwell, p.total,
           to_char(p.started, 'YYYY-MM-DD HH24:MI:SS')                     AS started,
           to_char(v.first_seen, 'YYYY-MM-DD HH24:MI')                     AS first_seen,
           v.first_seen < p.started - interval '5 seconds'                 AS returning,
           v.visits                                                        AS total_visits,
           v.page_views                                                    AS total_pages,
           (SELECT json_agg(json_build_object('t', to_char(n.ts, 'HH24:MI:SS'), 'k', n.kind,
                     'p', n.path || coalesce('?' || n.query, ''), 'l', n.label, 'd', n.dwell, 'e', n.estimated) ORDER BY n.ts, n.id)
              FROM timed n WHERE n.who = p.who AND n.sn = p.sn)            AS steps
    FROM picked p LEFT JOIN web_visitors v ON v.visitor_id = p.visitor_id
    ORDER BY p.started DESC`, P);

  // With a time filter, only page views longer than it count here.
  const pages = await q(`${cte}
    SELECT n.path || coalesce('?' || n.query, '')                          AS page,
           count(*)                                                        AS views,
           count(DISTINCT n.who)                                           AS visitors,
           count(*) FILTER (WHERE n.starts = 1)                            AS landings,
           round(avg(n.dwell), 1)                                          AS avg_dwell
    FROM timed n JOIN sess s USING (who, sn)
    WHERE n.kind = 'page' AND ${bySource('s.source')} AND ($3 = 0 OR n.dwell > $3)
    GROUP BY 1 ORDER BY views DESC, landings DESC LIMIT 25`, P);

  const countries = await q(`${cte}
    SELECT coalesce(country, '?') AS country, count(*) AS sessions, count(DISTINCT who) AS visitors
    FROM sess WHERE ${filter}
    GROUP BY 1 ORDER BY sessions DESC LIMIT 20`, P);

  return { sources, sessions, pages, countries, total: sessions[0]?.total ?? 0 };
}

const DASHBOARD = path.join(here, 'dashboard.html');

async function admin(req, res, url) {
  const noStore = { 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow' };
  if (!ADMIN_PASSWORD) { res.writeHead(404, noStore); return res.end('Not found'); }
  if (!authorised(req)) {
    res.writeHead(401, { ...noStore, 'www-authenticate': 'Basic realm="Whistle analytics", charset="UTF-8"' });
    return res.end('Login required');
  }
  if (url.pathname === '/admin/analytics/data') {
    const days = Math.min(365, Math.max(1, parseInt(url.searchParams.get('days') ?? '30', 10) || 30));
    try {
      const source = (url.searchParams.get('source') ?? '').trim().slice(0, 200) || null;
      const minSec = Math.min(86400, Math.max(0, Number(url.searchParams.get('min') ?? 0) || 0));
      const body = JSON.stringify(await metrics(days, source, minSec));
      res.writeHead(200, { ...noStore, 'content-type': 'application/json' });
      return res.end(body);
    } catch (e) {
      res.writeHead(500, { ...noStore, 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: e.message }));
    }
  }
  res.writeHead(200, { ...noStore, 'content-type': 'text/html; charset=utf-8' });
  fs.createReadStream(DASHBOARD).pipe(res);
}

// ---------- server ----------

// ---------- canonical URLs: one address per page, for search engines ----------
// www.whistle.ing -> whistle.ing, and /films/x/ -> /films/x (every link, canonical and sitemap entry uses no
// trailing slash). GET/HEAD only, so the beacon and anything posted keep working; admin pages are left alone.
const CANONICAL_HOST = process.env.CANONICAL_HOST ?? 'whistle.ing';

function canonicalRedirect(req, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return null;
  if (url.pathname.startsWith('/admin/') || url.pathname.startsWith('/_w/')) return null;
  const host = String(req.headers.host ?? '').toLowerCase().split(':')[0];
  const www = host === `www.${CANONICAL_HOST}`;
  const p = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') || '/' : url.pathname;
  if (!www && p === url.pathname) return null;
  return `${www ? `https://${CANONICAL_HOST}` : ''}${p}${url.search}`;
}

// GET /_w/geo: the visitor's country and state as Cloudflare saw them (CF-IPCountry, and CF-Region-Code from
// the "Add visitor location headers" managed transform), so /race can open on South or North Indian films.
// Read straight from the request headers: nothing is logged or stored, and no outside service is asked.
function geo(req, res) {
  const h = (k) => (req.headers[k] ? String(req.headers[k]).slice(0, 8).toUpperCase() : null);
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'private, no-store' });
  res.end(JSON.stringify({ country: h('cf-ipcountry'), region: h('cf-region-code') }));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const moved = canonicalRedirect(req, url);
  if (moved) {
    res.writeHead(301, { location: moved, 'cache-control': 'public, max-age=86400' });
    return res.end();
  }
  if (url.pathname === '/_w/e') return beacon(req, res);
  if (url.pathname === '/_w/geo') return geo(req, res);
  if (url.pathname === '/admin/analytics' || url.pathname.startsWith('/admin/analytics/')) return admin(req, res, url);
  proxy(req, res);
});
// Long-lived connections (Vite's HMR socket in dev) pass straight through.
server.on('upgrade', (req, socket, head) => {
  const up = http.request({ host: UPSTREAM.hostname, port: UPSTREAM.port, path: req.url, headers: req.headers, method: req.method });
  up.on('upgrade', (upRes, upSocket, upHead) => {
    socket.write(`HTTP/1.1 101 Switching Protocols\r\n${Object.entries(upRes.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`);
    if (upHead.length) socket.write(upHead);
    upSocket.pipe(socket).pipe(upSocket);
  });
  up.on('error', () => socket.destroy());
  up.end(head);
});

await ensureSchema();
purge();
server.listen(PORT, '::', () => {
  console.log(`[analytics] listening on :${PORT}, proxying to ${UPSTREAM.href}, db ${DB_URL.replace(/:[^:@/]+@/, ':***@')}`);
  if (!ADMIN_PASSWORD) console.log('[analytics] ANALYTICS_ADMIN_PASSWORD is not set: the dashboard is disabled');
});

async function shutdown() {
  server.close();
  await flush();
  await pool.end().catch(() => {});
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
