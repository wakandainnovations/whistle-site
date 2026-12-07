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
    host: '', // who hosts the site and where, e.g. 'Cloudflare Pages (servers worldwide)'
    postRetention: '', // how long collected posts are kept before deletion, e.g. '30 days for YouTube comments and 6 months for other posts'
    courts: '', // city whose courts handle disputes, e.g. 'Chennai'
    updated: '2026-11-26',
    draft: true, // shows "Draft, to be reviewed before launch" on both pages
  },
  previewNote: '', // set text here to show a ribbon at the top of every page
};

// Language filters on the homepage, in launch order.
export const LANGUAGES = ['Tamil', 'Telugu', 'Malayalam', 'Kannada', 'Hindi', 'English'] as const;

// Films kept off the Whistle Race page entirely (timeline, leaderboard and movers), e.g. pulled from
// theatres early. They stay everywhere else on the site. Film ids (file names).
export const RACE_HIDDEN: string[] = ['mysaa']; // Mysaa: not running in theatres (2026-12-04)

// Films released before this date are test data: too little collected for their numbers to be trusted, so
// they are kept off the whole site (no page, card, list, race spot, badge or sitemap entry). Their files in
// src/data/films stay as test data. The first public film is G.D.N (2026-08-07); films with no release
// date aren't affected. See isPublic in src/lib/films.ts.
export const PUBLIC_FROM = '2026-08-07';
