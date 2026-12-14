// /sitemap.xml: every page search engines should index. Films with sample data are left out (their
// pages are also noindex), and so are the badge SVGs.
import type { APIRoute } from 'astro';
import { getFilms } from '../lib/films';
import { ottLists, ottPath, hasOttPage } from '../lib/seo';

// No trailing slashes: the canonical form (the server 301s /x/ to /x)
const PAGES = ['/', '/films', '/release-dates', '/race', '/how', '/creators', '/contact', '/privacy', '/terms'];

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

export const GET: APIRoute = async ({ site }) => {
  const films = (await getFilms()).filter((f) => !f.data.sample);
  const built = new Date().toISOString().slice(0, 10);
  // /ott-releases is noindex while it has nothing to list (src/pages/ott-releases.astro)
  const ott = ottLists(films);
  const pages = ott.coming.length + ott.fresh.length + ott.announced.length ? [...PAGES, '/ott-releases'] : PAGES;
  const urls = [
    ...pages.map((p) => ({ loc: new URL(p, site).href, lastmod: built })),
    ...films.map((f) => ({ loc: new URL(`/films/${f.id}`, site).href, lastmod: f.data.syncedOn ?? f.data.watchCheckedOn ?? built })),
    // one OTT page per film (src/pages/films/[slug]/ott.astro), dated by the last OTT check
    ...films.filter((f) => hasOttPage(f.data)).map((f) => ({ loc: new URL(ottPath(f.id), site).href, lastmod: f.data.ott?.checkedOn ?? f.data.watchCheckedOn ?? f.data.syncedOn ?? built })),
  ];
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((u) => `  <url><loc>${esc(u.loc)}</loc><lastmod>${u.lastmod.slice(0, 10)}</lastmod></url>`).join('\n')}
</urlset>
`;
  return new Response(body, { headers: { 'Content-Type': 'application/xml; charset=utf-8' } });
};
