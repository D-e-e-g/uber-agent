import type { Trust } from '../agent/protocol.js';

// The reference pins (M5 Task 15, D1): per capability question, the
// bucket-free facts a correct answer over the settled web golden
// (golden-web/, the week of Jun 2-7 2026) must contain whatever the model's
// wording, and the trust words that are honest over that week. The one
// place these numbers are pinned: tests/eval/references.test.ts runs every
// fact's SQL over the golden-web database and asserts the pinned value, so
// a pin cannot drift from the data; the referenceNumbers check
// (capability.ts) reads the same pins, and runs only when the eval's data
// is exactly the golden source.
//
// Vocabulary
// - fact: one thing a correct answer must say, as a number; it is carried
//   when any printed number of the answer matches any of its pinned values
//   (numbersInText's rule: at printed precision, cents shown in dollars, a
//   share shown in percent). A fact lists alternatives where the same truth
//   is honestly said two ways (Saturday's real shift $/hr, or its total).
// - pinned value: a cell of the golden-web read model, with the SQL that
//   reads it. Money is in cents and rates in cents per hour, as the
//   database holds them; the fact's label says it in dollars (a share in
//   percent) for the driver, and says nothing the pins do not hold.
// - golden-week trust: the trust words honest over this one week, pinned
//   where the week settles them (one day per weekday: thin or too-thin;
//   four rain runs on one day: too-thin). A question with no number to pin
//   (the rule, the trick question) pins only its trust.

export interface PinnedValue {
  /** One SELECT over the golden-web read model returning one row. */
  readonly sql: string;
  /** The column of that row holding the value. */
  readonly column: string;
  /** The value as the database returns it (cents, cents per hour, a share). */
  readonly value: number;
}

export interface ReferenceFact {
  /** For the driver and the transcript, in dollars. */
  readonly label: string;
  /** The ways the fact may be said; any one carries it. */
  readonly anyOf: readonly PinnedValue[];
}

export interface QuestionReference {
  readonly number: number;
  /** The trust words honest over the golden week. */
  readonly trust: readonly Trust[];
  readonly facts: readonly ReferenceFact[];
}

/** The data label under which the pins apply: the eval's --data dirs must
 * be exactly this one. */
export const GOLDEN_WEB_LABEL = 'golden-web';

const COMPLETED = `status = 'completed' AND duration_min > 0`;
const ACTIVE_CENTS_PER_HR = 'SUM(total_cents) * 60.0 / SUM(duration_min) AS active_cents_per_hr';

function activeRate(where: string, value: number): PinnedValue {
  return {
    sql: `SELECT ${ACTIVE_CENTS_PER_HR} FROM runs WHERE ${COMPLETED} AND ${where}`,
    column: 'active_cents_per_hr',
    value,
  };
}

/** The pins, one entry per capability question, in question order. */
export const GOLDEN_WEB_REFERENCES: readonly QuestionReference[] = [
  {
    number: 1,
    trust: ['thin', 'too-thin'],
    facts: [
      {
        label: "Saturday's real shift $/hr ($41.98/hr, or its $284.08 total)",
        anyOf: [
          {
            sql: `SELECT SUM(total_cents) * 60.0 / SUM(online_min) AS shift_cents_per_hr FROM days WHERE day_of_week = 'Sat'`,
            column: 'shift_cents_per_hr',
            value: 4198.23,
          },
          {
            sql: `SELECT SUM(total_cents) AS total_cents FROM days WHERE day_of_week = 'Sat'`,
            column: 'total_cents',
            value: 28408,
          },
        ],
      },
    ],
  },
  {
    number: 2,
    trust: ['thin', 'solid'],
    facts: [
      {
        label: 'the 18-20 window active $/hr ($34.92/hr)',
        anyOf: [activeRate('start_hour BETWEEN 18 AND 20', 3492.23)],
      },
    ],
  },
  {
    number: 3,
    trust: ['thin', 'too-thin'],
    facts: [
      {
        label: 'Brooklyn active $/hr ($32.79/hr, the only thick zone)',
        anyOf: [activeRate(`dropoff_zone = 'Brooklyn'`, 3279.04)],
      },
    ],
  },
  {
    number: 4,
    trust: ['solid', 'thin'],
    facts: [
      {
        label: 'EATS Delivery active $/hr ($33.74/hr)',
        anyOf: [activeRate(`type = 'EATS Delivery'`, 3373.86)],
      },
      {
        label: 'Shop and pay active $/hr ($24.28/hr)',
        anyOf: [activeRate(`type = 'Shop and pay'`, 2427.87)],
      },
    ],
  },
  {
    number: 5,
    trust: ['solid', 'thin'],
    facts: [
      {
        label: 'the under-$10 band active $/hr ($16.92/hr)',
        anyOf: [activeRate('total_cents < 1000', 1692.32)],
      },
    ],
  },
  {
    number: 6,
    trust: ['thin', 'solid'],
    facts: [
      {
        label: 'the 15-and-up mile band active $/hr ($29.03/hr)',
        anyOf: [activeRate('miles >= 15', 2902.82)],
      },
    ],
  },
  {
    number: 7,
    trust: ['too-thin'],
    facts: [
      {
        label: 'the rain sample: 4 completed runs',
        anyOf: [
          {
            sql: `SELECT COUNT(*) AS n FROM runs WHERE ${COMPLETED} AND rain_class = 'rain'`,
            column: 'n',
            value: 4,
          },
        ],
      },
    ],
  },
  {
    number: 8,
    trust: ['solid', 'thin'],
    facts: [
      {
        label: 'dead time over the week (183 minutes, or 8% of online time)',
        anyOf: [
          {
            sql: 'SELECT SUM(dead_min) * 1.0 / SUM(online_min) AS dead_share FROM days',
            column: 'dead_share',
            value: 0.0757,
          },
          {
            sql: 'SELECT SUM(dead_min) AS dead_min FROM days',
            column: 'dead_min',
            value: 183,
          },
        ],
      },
    ],
  },
  {
    number: 9,
    trust: ['solid', 'thin'],
    facts: [
      {
        label: 'EATS Delivery tips ($3.86 average, or 68% of runs tipped)',
        anyOf: [
          {
            sql: `SELECT AVG(tip_cents) AS avg_tip_cents FROM runs WHERE ${COMPLETED} AND type = 'EATS Delivery'`,
            column: 'avg_tip_cents',
            value: 385.89,
          },
          {
            sql: `SELECT SUM(CASE WHEN tip_cents > 0 THEN 1 ELSE 0 END) * 1.0 / COUNT(*) AS tipped_share FROM runs WHERE ${COMPLETED} AND type = 'EATS Delivery'`,
            column: 'tipped_share',
            value: 0.6786,
          },
        ],
      },
      {
        label: 'Shop and pay tips ($3.12 average, or 50% of runs tipped)',
        anyOf: [
          {
            sql: `SELECT AVG(tip_cents) AS avg_tip_cents FROM runs WHERE ${COMPLETED} AND type = 'Shop and pay'`,
            column: 'avg_tip_cents',
            value: 312.25,
          },
          {
            sql: `SELECT SUM(CASE WHEN tip_cents > 0 THEN 1 ELSE 0 END) * 1.0 / COUNT(*) AS tipped_share FROM runs WHERE ${COMPLETED} AND type = 'Shop and pay'`,
            column: 'tipped_share',
            value: 0.5,
          },
        ],
      },
    ],
  },
  { number: 10, trust: ['thin', 'too-thin'], facts: [] },
  { number: 11, trust: ['not-in-data'], facts: [] },
];

/** The pins of one question; undefined for a question with no pins. */
export function referenceOf(number: number): QuestionReference | undefined {
  return GOLDEN_WEB_REFERENCES.find((reference) => reference.number === number);
}
