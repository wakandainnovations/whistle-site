// The films the website shows. Every page reads films through getFilms(), never getCollection('films'),
// so one rule decides what's on the site (hasEnoughTalk in ./now): a film the collector tracks needs more
// than 1,000 collected posts; one it doesn't track needs more than 100 sentiment-scored posts. Released or
// upcoming. A film below it has no page, badge, card, race spot or homepage slot until a later sync takes
// it over the line. Scored posts also decide whether a Whistle % is promoted or banded (scoreSolid).
import { getCollection, type CollectionEntry } from 'astro:content';
import { hasEnoughTalk } from './now';
import { PUBLIC_FROM } from '../site.config';

export type Film = CollectionEntry<'films'>;

// Released before PUBLIC_FROM = test data, never shown (the file stays for testing).
// A film with no release date (not announced yet, or postponed / wrongly listed per src/data/postponed.json)
// isn't shown either: no page, card or listing until a date is known. The sync keeps its file and data.
export const isPublic = (f: Film) => !!f.data.releaseDate && f.data.releaseDate >= PUBLIC_FROM;

export const isShown = (f: Film) => isPublic(f) && hasEnoughTalk(f);

export async function getFilms(): Promise<Film[]> {
  return getCollection('films', isShown);
}

// The homepage and the Whistle Race leave out films the collector stopped tracking as off-topic
// (trackingStopped: its keywords mostly found posts about something else, e.g. "Relax", "High").
// /films, search and the film pages still use getFilms(), so those films stay findable.
// Films whose release was postponed with no new date (postponed) are left out the same way.
export const isListed = (f: Film) => !f.data.trackingStopped && !f.data.postponed;

export async function getListedFilms(): Promise<Film[]> {
  return (await getFilms()).filter(isListed);
}
