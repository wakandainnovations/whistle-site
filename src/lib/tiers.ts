// The Whistle's four bands. Kept apart from score.ts so browser scripts can import them without pulling in
// score.ts, which reads every film file at build time (that would ship all film data to visitors).

// A score is said as "62% Whistle", the way people say "8.2 on IMDb".
// The bands are named after how loud the whistle is; `waves` is how many sound waves the band's icon shows.
export type Tier = { name: string; min: number; max: number; waves: 0 | 1 | 2 | 3; line: string; text: string };

export const TIERS: Tier[] = [
  { name: 'Full Whistle', min: 75, max: 100, waves: 3, line: 'The hall is on its feet.', text: 'The crowd loved it. Opening-day energy that lasted.' },
  { name: 'Whistle-worthy', min: 60, max: 74, waves: 2, line: 'Loud and happy.', text: 'Clearly positive, with a vocal minority against.' },
  { name: 'Half Whistle', min: 40, max: 59, waves: 1, line: 'Split down the aisle.', text: 'The house is split. Expect debate.' },
  { name: 'No Whistle', min: 0, max: 39, waves: 0, line: 'Crickets.', text: 'The conversation turned against the film.' },
];
