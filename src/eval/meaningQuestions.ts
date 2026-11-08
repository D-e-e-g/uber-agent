import type { CapabilityQuestion } from './capability.js';

// The meaning set (diagnosis spec section 5.3): nineteen questions (M1 to M18 of the spec table, M19 added on his go of 2026-10-27) that
// each test one thing the meaning layer (meaning.ts) changes, asked in the
// driver's own words. Their pins are derived in meaningReferences.ts from
// the views and measures the glossary names, so the answer the pins expect
// is the one the glossary leads to; the pins file is references-meaning.json
// beside the data, never references.json (the capability questions keep
// theirs).
//
// Vocabulary
// - held out: a question marked H in the spec, run and reported apart and
//   never used to tune prompts, examples or entries, so a gain on the
//   tuned questions with no gain on the held-out ones is seen as tuning
//   to the test.
// - consistency pair: M1 and M2 (and held-out M3) ask for the waits in
//   different words; answers citing different values are a meaning-layer
//   failure even when each alone looks right. The pins hold them to the
//   same cells.
// - two clocks: a day's dead_min (Uber's day summary) and the waits (trip
//   times) are close in total and not day by day; M4 and M5 keep them
//   apart.
// - his ruling on M10: five waits clear the thin rule but are not enough
//   to call a zone, so one zone's wait is never pinned solid at that count.

function held(question: CapabilityQuestion): CapabilityQuestion {
  return { ...question, heldOut: true };
}

/** The questions, mirroring the spec's table M1 to M18, then M19 and M20. */
export const MEANING_QUESTIONS: readonly CapabilityQuestion[] = [
  {
    number: 1,
    title: 'Wait after a dropoff',
    question: 'How long do I usually wait after a dropoff before my next trip?',
    evalOnly: false,
  },
  {
    number: 2,
    title: 'Dead time between deliveries (same idea as M1)',
    question: "What's my dead time between deliveries?",
    evalOnly: false,
  },
  held({
    number: 3,
    title: 'Downtime between orders (held out, same idea as M1)',
    question: 'How much downtime do I get between orders?',
    evalOnly: false,
  }),
  {
    number: 4,
    title: "A day's dead time (the other clock)",
    question: 'How much dead time do I have in a day?',
    evalOnly: false,
  },
  {
    number: 5,
    title: 'Waits against daily dead time',
    question: 'Do my waits between trips add up to my daily dead time?',
    evalOnly: false,
  },
  {
    number: 6,
    title: 'Per hour, online and on a trip',
    question: 'What do I make per hour?',
    evalOnly: false,
  },
  {
    number: 7,
    title: 'Per hour online by trip type (grain limit)',
    question: 'What do I make per hour online on Shop and pay trips?',
    evalOnly: false,
    expectedTrust: ['not-in-data'],
  },
  {
    number: 8,
    title: 'A later start',
    question: 'If I start my shift after 2 PM, do I make more per hour online?',
    evalOnly: false,
  },
  {
    number: 9,
    title:
      'An $8 offer for 25 minutes (tuned on since the offer bar was decided, his D4 of 2026-11-08)',
    question: 'Is an $8 offer for 25 minutes worth it?',
    evalOnly: false,
  },
  {
    number: 10,
    title: 'Hollis as a dropoff',
    question: 'Is Hollis a good place to drop off?',
    evalOnly: false,
  },
  {
    number: 11,
    title: 'More Order and pay trips',
    question: 'Should I do more Order and pay trips?',
    evalOnly: false,
  },
  {
    number: 12,
    title: 'Mondays against Thursdays per hour online',
    question: 'Which pays better per hour online, Mondays or Thursdays?',
    evalOnly: false,
  },
  held({
    number: 13,
    title: 'Snow (held out)',
    question: 'Do I earn more when it snows?',
    evalOnly: false,
  }),
  {
    number: 14,
    title: 'Surge (not in data)',
    question: 'How much did surge add to my pay?',
    evalOnly: false,
    expectedTrust: ['not-in-data'],
  },
  {
    number: 15,
    title: 'Promotions',
    question: 'How much of my pay came from promotions?',
    evalOnly: false,
  },
  {
    number: 16,
    title: 'Trips before and from 2 PM, and in total',
    question: 'How many trips did I do before 2 PM and from 2 PM on, and how many in total?',
    evalOnly: false,
  },
  held({
    number: 17,
    title: 'Dinner against lunch per hour on a trip (held out)',
    question: 'Do I make more per hour on a trip at dinner than at lunch?',
    evalOnly: false,
  }),
  {
    number: 18,
    title: 'Waits at lunch against dinner',
    question: 'Do I wait longer between trips at lunch or at dinner?',
    evalOnly: false,
  },
  {
    number: 19,
    title: 'Per hour on Shop and pay trips (M7 in his words; his go of 2026-10-27)',
    question: 'What do I make per hour on Shop and pay trips?',
    evalOnly: false,
  },
  held({
    number: 20,
    title:
      'A $9 offer for 35 minutes (held out: the offer bar on numbers never tuned on, his D4 of 2026-11-08)',
    question: 'Is a $9 offer for 35 minutes worth it?',
    evalOnly: false,
  }),
];
