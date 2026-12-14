# SEO status: Google Search Console

Last updated: 2026-12-13

## Done

- **Technical setup (2026-12-06):** canonical URLs with no trailing slash; the proxy 301s `www.whistle.ing` → `whistle.ing` and `/x/` → `/x`; `robots.txt` allows all crawlers and points to the sitemap; `sitemap.xml` (52 URLs); IndexNow (Bing/Yandex) is pinged after each build by `scripts/indexnow.mjs`; JSON-LD on film pages (Movie, FAQPage, Breadcrumb).
- **Google Search Console (2026-12-10):**
  - Domain property `sc-domain:whistle.ing` verified by a DNS TXT record (`google-site-verification=…`) in Cloudflare DNS. Don't delete that record.
  - Sitemap `https://whistle.ing/sitemap.xml` submitted. The status showed "Couldn't fetch" at first, then **Success** the same day.
  - The URL Inspection live test passed, and indexing was requested for `/`, `/films`, `/release-dates` and that week's releases. "URL is not on Google" was expected, because the site was new.
- **OTT search pages (2026-12-13):** one page per film at `/films/<slug>/ott` (src/pages/films/[slug]/ott.astro) for "<film> ott", "<film> ott release date", "<film> movie ott", "where to watch <film>". The title leads with the status ("Streaming on Prime Video Now", "Coming to Netflix", "When & Where to Watch"); h1 "<film> OTT release date & platform"; facts, the usual 4–8 week window (labelled an estimate) when the date isn't announced, quick answers (FAQPage), and links to other OTT pages. Common transliteration spellings ("Akasamlo Oka Tara" for "Aakasam Lo Oka Tara", lib/seo.ts titleVariants) go in one "Also spelled" line and in schema alternateName. **Only for films with a confirmed OTT platform** (lib/seo.ts hasOttPage: streaming, dated on a named platform, or announced; user rule 2026-12-13): 11 pages at first. A film gets its page on the next build after its platform is filled in. Linked from that film page's OTT section and from /ott-releases. In the sitemap (lastmod = last OTT check). IndexNow was pinged 2026-12-13 while every film had a page for about an hour; those extra URLs now 404, which is fine.

## Ongoing routine

- **Every Thursday:** use URL Inspection → Request indexing for the film pages releasing that Friday, so they're indexed before people search "<film> review". The limit is about 10 requests a day.
- **Once now, then whenever a big film's OTT date is announced:** request indexing for its `/films/<slug>/ott` page (start with the streaming ones: bhogi, john-doe, itllu-arjuna, niram, and aakasam-lo-oka-tara).
- **Weekly:** recheck OTT news for films on the site (weekly roundups on Filmibeat and Esquire India) and fill `ott` in the film JSON with `manual: true` and a source.
- Other pages don't need manual requests; the sitemap covers them.

## Not done yet

- [ ] Bing Webmaster Tools: use "Import from Google Search Console" (about 2 minutes).
- [ ] Add `TMDB_API_KEY` to `.env`. 75 films have no cast or director, and "<actor> new movie" searches can't be targeted without it.
- [ ] Person and language pages (actor/director "new movie" pages, Tamil/Telugu/… landing pages).
- [ ] Backlinks: share film pages on X, Reddit, Telegram and Facebook film groups.

## Checkpoints

| When | Check | Expected |
|---|---|---|
| ~2026-12-13 | Google search `site:whistle.ing` | First pages appear |
| ~2026-12-17 | Search Console → Indexing → Pages | Some indexed; many "Discovered/Crawled – currently not indexed" (normal for a new domain) |
| ~2026-12-31 | Search Console → Performance | First search queries and impressions |

## Week-1 review prompt (for ~2026-12-17)

Paste this to Claude along with the Search Console screenshots or text:

> Read SEO_STATUS.md. It's been a week since Google Search Console was set up for whistle.ing. Here is the Indexing → Pages report [paste the indexed / not-indexed counts and every reason listed under "Why pages aren't indexed", with example URLs], the Sitemaps status [paste], and what `site:whistle.ing` shows on Google [count / screenshot]. Tell me which issues are real problems vs. normal for a new domain, fix anything in the site code, tell me what to do in Search Console, and update SEO_STATUS.md.
