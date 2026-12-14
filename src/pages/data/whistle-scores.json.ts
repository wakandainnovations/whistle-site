// /data/whistle-scores.json: the Whistle % and the daily Buzz exactly as the film pages show them, for
// machines. AuraDataFiller reads it every week (--weekly-releases-once) to save each new release's
// Whistle (as a rating out of 10) and its buzz around release into the aura database.
//
// It goes through the same code as the pages, so the numbers can never drift from what a visitor sees:
// getFilms() decides which films are on the site, headWhistle() is the % on the film page, and
// dailyBuzz() is the timeline (rounded the way the chart's hover label shows it). Sample films are left out.
//
// Shape:
//   { generatedAt, films: [{ slug, auraId, auraName, title, aka, language, releaseDate, whistle,
//                            buzz: { "YYYY-MM-DD": 0-100, ... } }] }
// `whistle` is 0-100, or null for a film listed without a score (or with fewer than MIN_GENUINE_PEOPLE people posting). `buzz` has one entry per tracked day
// (tracking.start to tracking.end); a day the collector never tracked has no entry, the way the chart
// draws it as no data.
import type { APIRoute } from 'astro';
import { getFilms } from '../../lib/films';
import { headWhistle, daysBetween } from '../../lib/score';
import { dailyBuzz } from '../../lib/buzz';

const addDays = (iso: string, n: number) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

export const GET: APIRoute = async () => {
  const films = await getFilms();
  const out = films
    .filter((f) => !f.data.sample)
    .map((film) => {
      const f = film.data;
      const r = f.report;
      const buzz: Record<string, number> = {};
      if (r) {
        const values = dailyBuzz(film, films);
        // the chart reads days past the end of mentions.daily (but inside the tracking window) as 0
        const tracked = daysBetween(r.tracking.start, r.tracking.end);
        for (let i = 0; i < tracked; i++) buzz[addDays(r.tracking.start, i)] = Math.round(values[i] ?? 0);
      }
      return {
        slug: film.id,
        auraId: f.auraId,
        auraName: f.auraName,
        title: f.title,
        aka: f.aka,
        language: f.language,
        releaseDate: f.releaseDate,
        whistle: headWhistle(r, f.releaseDate, f.language),
        buzz,
      };
    });
  const body = JSON.stringify({ generatedAt: new Date().toISOString(), films: out });
  return new Response(body, { headers: { 'Content-Type': 'application/json; charset=utf-8' } });
};
