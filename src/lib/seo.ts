// Text the film page and the list pages use to answer what people search for:
// "<film> hit or flop", "<film> review rating", "<film> OTT release date", "<film> release date".
// Every answer comes from data the site already shows; nothing is guessed.
import type { CollectionEntry } from 'astro:content';
import { formatDate } from './score';

type Film = CollectionEntry<'films'>;
const DAY = 864e5;
const longDate = { month: 'long', day: 'numeric', year: 'numeric' } as const;
export const longDay = (iso: string) => formatDate(iso, longDate);

/** Today in India (YYYY-MM-DD): release days and OTT dates are Indian dates. */
export const todayIST = (now = Date.now()) => new Date(now + 5.5 * 3600_000).toISOString().slice(0, 10);
export const daysFrom = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY);

// ---------- hit or flop ----------
// The audience's verdict from the Whistle (its four bands, lib/score.ts TIERS). Word of mouth, not box
// office: the page says so every time it shows one.
/** The hit-or-flop verdict is shown only once this many days have passed since release, so an early
 *  call from a few days of talk doesn't sway how the film does in theatres. */
export const VERDICT_AFTER_DAYS = 12;
/** The date the verdict shows up (YYYY-MM-DD), or null without a release date. */
export function verdictFrom(releaseDate: string | null): string | null {
  if (!releaseDate) return null;
  const d = new Date(`${releaseDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + VERDICT_AFTER_DAYS);
  return d.toISOString().slice(0, 10);
}

export type Verdict = { label: string; short: 'Hit' | 'Above average' | 'Average' | 'Flop'; tone: 'pos' | 'mid' | 'neg' };
export function audienceVerdict(score: number): Verdict {
  if (score >= 75) return { label: 'a hit with audiences', short: 'Hit', tone: 'pos' };
  if (score >= 60) return { label: 'above average with audiences', short: 'Above average', tone: 'pos' };
  if (score >= 40) return { label: 'average: audiences are split', short: 'Average', tone: 'mid' };
  return { label: 'a flop with audiences', short: 'Flop', tone: 'neg' };
}

// ---------- OTT release ----------
export type OttStatus =
  | { kind: 'streaming'; platform: string; since: string | null }
  | { kind: 'dated'; platform: string | null; date: string }
  | { kind: 'announced'; platform: string }
  | { kind: 'unannounced'; checkedOn: string | null };

/** Where and when the film streams in India. A placeholder `watch` list is never used. */
export function ottStatus(f: Film['data'], today = todayIST()): OttStatus {
  const o = f.ott;
  if (o?.date && o.date > today) return { kind: 'dated', platform: o.platform, date: o.date };
  if (o?.platform && !o.date && o.streaming === false) return { kind: 'announced', platform: o.platform };
  if (o?.platform) return { kind: 'streaming', platform: o.platform, since: o.date };
  if (o?.date) return { kind: 'dated', platform: null, date: o.date };
  if (f.watch.length && !f.watchPlaceholder) return { kind: 'streaming', platform: f.watch[0], since: null };
  return { kind: 'unannounced', checkedOn: o?.checkedOn ?? f.watchCheckedOn ?? null };
}

/** One plain sentence answering "<film> OTT release date". */
export function ottSentence(f: Film['data'], today = todayIST()): string {
  const s = ottStatus(f, today);
  const others = f.watch.length > 1 && !f.watchPlaceholder ? `, and also on ${f.watch.slice(1).join(' and ')}` : '';
  if (s.kind === 'streaming') {
    return s.since
      ? `${f.title} has been streaming on ${s.platform} since ${longDay(s.since)}${others}.`
      : `${f.title} is streaming on ${s.platform} in India${others}.`;
  }
  if (s.kind === 'dated') {
    return s.platform
      ? `${f.title} starts streaming on ${s.platform} on ${longDay(s.date)}.`
      : `${f.title}'s OTT release date is ${longDay(s.date)}. The streaming platform hasn't been confirmed yet.`;
  }
  if (s.kind === 'announced') {
    return `${f.title} will stream on ${s.platform} after its run in theatres. The OTT release date hasn't been announced yet.`;
  }
  const out = f.releaseDate && f.releaseDate <= today;
  return out
    ? `The OTT release date and platform for ${f.title} haven't been announced yet. Most new ${f.language} films reach OTT four to eight weeks after their theatrical release.`
    : `${f.title} releases in theatres first${f.releaseDate ? ` on ${longDay(f.releaseDate)}` : ''}. Its OTT release date and platform haven't been announced yet.`;
}

/** "Released in theatres on ..." / "Releases in theatres on ..." */
export function releaseSentence(f: Film['data'], today = todayIST()): string {
  if (f.postponed?.wrongDate) return `${f.title} hasn't been released yet; its release date hasn't been announced${f.postponed.expected ? ` (the makers expect ${f.postponed.expected})` : ''}.`;
  if (f.postponed) return `${f.title} was due in theatres on ${longDay(f.postponed.was)}, but its release was postponed; the new date hasn't been announced yet.`;
  if (!f.releaseDate) return `${f.title}'s release date hasn't been announced yet.`;
  const d = daysFrom(today, f.releaseDate);
  if (d > 0) return `${f.title} releases in theatres on ${longDay(f.releaseDate)}, ${d === 1 ? 'tomorrow' : `in ${d} days`}.`;
  if (d === 0) return `${f.title} releases in theatres today, ${longDay(f.releaseDate)}.`;
  return `${f.title} released in theatres on ${longDay(f.releaseDate)}.`;
}

/** "Directed by X, starring A, B and C." or '' */
export function creditsSentence(f: Film['data']): string {
  const cast = f.cast.slice(0, 4);
  const starring = cast.length ? `starring ${cast.length > 1 ? `${cast.slice(0, -1).join(', ')} and ${cast.at(-1)}` : cast[0]}` : '';
  if (f.director) return `${f.title} (${f.language}) is directed by ${f.director}${starring ? `, ${starring}` : ''}.`;
  return starring ? `${f.title} (${f.language}) is ${starring.replace('starring', 'a film starring')}.` : '';
}

// ---------- /ott-releases ----------
// Coming to OTT: an announced date ahead. Now streaming: reached OTT in the last 120 days (by OTT date,
// or, without one, released in theatres in the last 90 days and streaming now). Placeholders never count.
export function ottLists(films: Film[], today = todayIST()) {
  const coming: { film: Film; date: string; platform: string | null }[] = [];
  const fresh: { film: Film; date: string | null; platform: string }[] = [];
  const announced: { film: Film; platform: string }[] = []; // platform known, date not yet
  for (const film of films) {
    const s = ottStatus(film.data, today);
    if (s.kind === 'dated') coming.push({ film, date: s.date, platform: s.platform });
    else if (s.kind === 'announced') announced.push({ film, platform: s.platform });
    else if (s.kind === 'streaming') {
      const recent = s.since
        ? daysFrom(s.since, today) <= 120
        : !!film.data.releaseDate && daysFrom(film.data.releaseDate, today) <= 90;
      if (recent) fresh.push({ film, date: s.since, platform: s.platform });
    }
  }
  coming.sort((a, b) => a.date.localeCompare(b.date));
  const key = (x: (typeof fresh)[number]) => x.date ?? x.film.data.releaseDate ?? '';
  fresh.sort((a, b) => key(b).localeCompare(key(a)));
  announced.sort((a, b) => (b.film.data.releaseDate ?? '').localeCompare(a.film.data.releaseDate ?? ''));
  return { coming, fresh, announced };
}

// ---------- /films/<slug>/ott ----------
/** The film's OTT page. For "<film> ott", "<film> ott release date", "<film> movie ott platform". */
export const ottPath = (id: string) => `/films/${id}/ott`;
/** Only films whose OTT platform is confirmed (streaming, dated on a named platform, or announced) get an
 *  OTT page; with nothing announced there's nothing for that page to answer. */
export const hasOttPage = (f: Film['data'], today = todayIST()) => {
  const s = ottStatus(f, today);
  return s.kind !== 'unannounced' && !!s.platform;
};

// Telugu/Tamil/Kannada/Malayalam postpositions people often write joined to the word before them
// ("Aakasam Lo" -> "Aakasamlo").
const PARTICLES = new Set(['lo', 'ki', 'ku', 'ni', 'nu', 'na', 'le', 'la', 'il', 'ul']);
/**
 * Other ways people spell a transliterated title in search: doubled vowels written single
 * ("Aakasam" -> "Akasam") and a postposition joined to the word before it ("Aakasam Lo" -> "Aakasamlo").
 * Used for alternateName and one "also spelled" line, never repeated keyword lists.
 */
export function titleVariants(title: string, aka: string[] = [], max = 3): string[] {
  const join = (s: string) => s.split(' ').reduce<string[]>((out, w) => {
    if (out.length && PARTICLES.has(w.toLowerCase())) out[out.length - 1] += w.toLowerCase();
    else out.push(w);
    return out;
  }, []).join(' ');
  const single = (s: string) => s.replace(/([aeiou])\1/gi, '$1');
  const seen = new Set([title.toLowerCase(), ...aka.map((a) => a.toLowerCase())]);
  const out: string[] = [];
  for (const v of [single(join(title)), join(title), single(title)]) {
    if (!/^[\x20-\x7E]+$/.test(v) || seen.has(v.toLowerCase())) continue;
    seen.add(v.toLowerCase());
    out.push(v);
  }
  return out.slice(0, max);
}

/** Days after the theatrical release most South Indian films reach OTT (the usual 4 to 8 weeks). */
export const OTT_WINDOW_DAYS = [28, 56] as const;
/** The usual OTT window from the theatrical date: an estimate, labelled as one wherever it's shown. */
export function ottWindow(releaseDate: string | null): { from: string; to: string } | null {
  if (!releaseDate) return null;
  const at = (n: number) => { const d = new Date(`${releaseDate}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  return { from: at(OTT_WINDOW_DAYS[0]), to: at(OTT_WINDOW_DAYS[1]) };
}
