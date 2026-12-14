// Names and wording used across the site. Change them here, not in the pages.
export const SITE = {
  brand: 'Whistle',
  endorsement: 'by Framehouse',
  company: 'Wakanda Innovations Lab',
  tagline: 'The crowd’s verdict, measured',
  description:
    'The Whistle Score reads public posts from the month before a film’s release to the month after, and turns the conversation into one number.',
  // Shown at the top of every page while the site is a preview. Set to '' to hide.
  // Legal pages (/privacy, /terms). Fill these in before launch; empty values show a visible placeholder.
  legal: {
    entity: 'Wakanda Innovations Lab', // registered legal name of the company
    address: '', // registered office address
    // Where /contact messages go. Never printed on the page: the browser only sees an encoded copy.
    contactEmail: 'help@wakandainnovationslab.com',
    // Optional form service (Formspree, Web3Forms...). When set, the form posts here and sends without
    // opening the visitor's email app. Left empty, "Send" opens their email app with the message filled in.
    formEndpoint: '',
    grievanceOfficer: '', // name of the Grievance Officer (India's DPDP Act and IT Rules)
    grievanceEmail: '', // the Grievance Officer's email, printed on /privacy (the law asks for real contact details)
    host: 'Cloudflare', // who hosts the site and where, e.g. 'Cloudflare Pages (servers worldwide)'
    postRetention: '28 days', // post text and links are deleted this long after publishing (AuraDataCopierService PostRetention, data.retention.days)
    courts: '', // city whose courts handle disputes, e.g. 'Chennai'
    updated: '2026-12-14',
    draft: true, // shows "Draft, to be reviewed before launch" on both pages
  },
  previewNote: '', // set text here to show a ribbon at the top of every page
};

// Language filters on the homepage, in launch order. Regional languages added 2026-12-12 come last.
export const LANGUAGES = ['Tamil', 'Telugu', 'Malayalam', 'Kannada', 'Hindi', 'English',
  'Gujarati', 'Odia', 'Assamese', 'Bhojpuri', 'Tulu', 'Haryanvi'] as const;
// These are only shown in language menus and filters while at least one film is in them, since most weeks
// have none.
export const OPTIONAL_LANGUAGES: ReadonlySet<string> = new Set(['Gujarati', 'Odia', 'Assamese', 'Bhojpuri', 'Tulu', 'Haryanvi']);

// Whistle Race groups: "All South-Indian Movies" and "All North-Indian Movies". English films (mostly
// Hollywood) play across India, so they sit in both. Any other language goes to North.
export const SOUTH_LANGUAGES: ReadonlySet<string> = new Set(['Tamil', 'Telugu', 'Malayalam', 'Kannada', 'Tulu', 'English']);
export const NORTH_EXCLUDED: ReadonlySet<string> = new Set(['Tamil', 'Telugu', 'Malayalam', 'Kannada', 'Tulu']);

// Films kept off the Whistle Race page entirely (timeline, leaderboard and movers), e.g. pulled from
// theatres early. They stay everywhere else on the site. Film ids (file names).
export const RACE_HIDDEN: string[] = ['mysaa']; // Mysaa: not running in theatres (2026-12-04)

// Films released before this date are test data: too little collected for their numbers to be trusted, so
// they are kept off the whole site (no page, card, list, race spot, badge or sitemap entry). Their files in
// src/data/films stay as test data. The first public film is G.D.N (2026-08-07); films with no release
// date aren't affected. See isPublic in src/lib/films.ts.
export const PUBLIC_FROM = '2026-08-07';
