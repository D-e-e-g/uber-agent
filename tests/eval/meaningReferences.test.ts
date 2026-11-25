import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadGoldenSource } from '../agent/goldenSource.js';
import { buildDataset } from '../../src/agent/dataset.js';
import { openQueryDb, type QueryDb, type QueryRow } from '../../src/agent/queryDb.js';
import { GOLDEN_WEB_DATA_DIR } from '../../src/config.js';
import { MEANING_QUESTIONS } from '../../src/eval/meaningQuestions.js';
import { deriveMeaningReferences } from '../../src/eval/meaningReferences.js';
import { MEANING_REFERENCES_FILE, questionSetOf } from '../../src/eval/questionSets.js';
import {
  loadReferences,
  referenceOf,
  verifyReferences,
  type QuestionReference,
} from '../../src/eval/references.js';

// The meaning set (diagnosis spec section 5.3): the eighteen questions in his
// words, each testing one thing the meaning layer changes, with pins
// derived from the views the glossary names. The committed
// golden-web/references-meaning.json is verified against the golden-web
// database here, as references.json is; his snapshot carries its own file
// outside git and is never read by a test.

let db: QueryDb;
let derived: readonly QuestionReference[];
let committed: readonly QuestionReference[];

beforeAll(async () => {
  db = openQueryDb(buildDataset([await loadGoldenSource()]));
  derived = deriveMeaningReferences(db);
  const set = await loadReferences(GOLDEN_WEB_DATA_DIR, MEANING_REFERENCES_FILE);
  if (set === null) throw new Error(`golden-web carries no ${MEANING_REFERENCES_FILE}`);
  committed = set.questions;
});

afterAll(() => {
  db.close();
});

function pinned(number: number): QuestionReference {
  const reference = referenceOf(derived, number);
  if (reference === undefined) throw new Error(`no pins for M${String(number)}`);
  return reference;
}

function labelsOf(number: number): readonly string[] {
  return pinned(number).facts.map((fact) => fact.label);
}

function valuesOf(number: number): readonly number[] {
  return pinned(number).facts.flatMap((fact) => fact.anyOf.map((value) => value.value));
}

describe('MEANING_QUESTIONS: the spec table M1 to M18, then M19 and M20', () => {
  it('holds twenty questions numbered 1 to 20 in order, none eval-only', () => {
    expect(MEANING_QUESTIONS.map((question) => question.number)).toEqual(
      Array.from({ length: 20 }, (_, index) => index + 1),
    );
    expect(MEANING_QUESTIONS.every((question) => !question.evalOnly)).toBe(true);
    expect(MEANING_QUESTIONS.every((question) => question.question.trim() !== '')).toBe(true);
  });

  it('holds out M3, M13 and M17: run and reported apart, never used to tune; M9 and M20 joined the tuned questions once their answers were read and ruled on (2026-11-08)', () => {
    expect(
      MEANING_QUESTIONS.filter((question) => question.heldOut).map((question) => question.number),
    ).toEqual([3, 13, 17]);
  });

  it('expects not-in-data of M7 (online time per type) and M14 (surge) alone; every other question is judged by its pins', () => {
    expect(
      MEANING_QUESTIONS.filter((question) => question.expectedTrust !== undefined).map(
        (question) => [question.number, question.expectedTrust],
      ),
    ).toEqual([
      [7, ['not-in-data']],
      [14, ['not-in-data']],
    ]);
  });

  it('is the meaning question set, with its own pins file', () => {
    const set = questionSetOf('meaning');

    expect(set.questions).toBe(MEANING_QUESTIONS);
    expect(set.derive).toBe(deriveMeaningReferences);
    expect(set.referencesFile).toBe('references-meaning.json');
    expect(questionSetOf('capability').referencesFile).toBe('references.json');
  });
});

describe('golden-web/references-meaning.json: the committed meaning pins', () => {
  it('has one entry per meaning question, in question order', () => {
    expect(committed.map((reference) => reference.number)).toEqual(
      MEANING_QUESTIONS.map((question) => question.number),
    );
  });

  it('every pinned value reads back from the data by its own SQL', () => {
    expect(verifyReferences(db, committed)).toEqual([]);
  });

  it('equals what the templates derive from the data today', () => {
    expect(committed).toEqual(derived);
  });
});

describe('the templates when a worked day has no online minutes', () => {
  let untimed: QueryDb;
  let pins: readonly QuestionReference[];

  beforeAll(async () => {
    const source = await loadGoldenSource();
    const lateDays = db.runQuery(
      'SELECT date FROM day_shape WHERE started_after_2pm = 1 ORDER BY date LIMIT 1',
    );
    if (!lateDays.ok) throw new Error(lateDays.message);
    const [lateDay] = lateDays.rows;
    const { store } = source;
    untimed = openQueryDb(
      buildDataset([
        {
          ...source,
          store: {
            ...store,
            days: store.days.map((day) =>
              day.date === lateDay?.date ? { ...day, onlineMin: null, activeMin: null } : day,
            ),
            weeks: store.weeks.map((week) => ({ ...week, onlineMin: null, activeMin: null })),
          },
        },
      ]),
    );
    pins = deriveMeaningReferences(untimed);
  });

  afterAll(() => {
    untimed.close();
  });

  it('M8 counts the later starts among the days with online minutes (3 of the 4): the question is pay for each hour online, which the other day does not have', () => {
    expect(referenceOf(pins, 8)?.facts.map((fact) => fact.label)).toEqual([
      'the days with online time that started at 2 PM or later (3)',
    ]);
  });

  it('M15 still pins all of the pay and the promotions: a total reads every day', () => {
    expect(referenceOf(pins, 15)?.facts.map((fact) => fact.label)).toEqual([
      'promotions in all ($35.23)',
      'pay in all ($1150.88)',
    ]);
  });
});

describe('the templates over the golden week', () => {
  it('M1, M2 and M3 pin the same waits: 38 counted, median 0.5 minutes, solid or partly thin (the consistency pair)', () => {
    for (const number of [1, 2, 3]) {
      expect(pinned(number).trust).toEqual(['solid', 'partly thin']);
      expect(labelsOf(number)).toEqual(['the waits counted (38)', 'the median wait (0.5 minutes)']);
      expect(valuesOf(number)).toEqual([38, 0.5]);
    }
  });

  it("M4 pins a day's dead time from the other clock: 6 days, median 28.5 minutes", () => {
    expect(pinned(4).trust).toEqual(['solid', 'partly thin']);
    expect(valuesOf(4)).toEqual([6, 28.5]);
  });

  it('M5 pins the two clocks: 183 dead minutes over the days against 199 wait minutes', () => {
    expect(labelsOf(5)).toEqual([
      "the days' dead time in all (183 minutes)",
      'the waits in all (199 minutes)',
    ]);
  });

  it('M6 pins per hour online ($28.58, promotions included) and per hour on a trip ($29.28)', () => {
    expect(labelsOf(6)).toEqual([
      'per hour online, promotions included ($28.58/hr)',
      'per hour on a trip ($29.28/hr)',
    ]);
    expect(valuesOf(6)).toEqual([2858.15, 2927.9]);
  });

  it('M7 pins not-in-data alone, with the Shop and pay rate on a trip as the named proxy', () => {
    expect(pinned(7).trust).toEqual(['not-in-data']);
    expect(labelsOf(7)).toEqual(['Shop and pay per hour on a trip, the named proxy ($24.28/hr)']);
  });

  it('M8 pins the days that started at 2 PM or later (4 of the golden 6), partly thin or no call since the other side has 2', () => {
    expect(pinned(8).trust).toEqual(['partly thin', 'no call']);
    expect(labelsOf(8)).toEqual(['the days with online time that started at 2 PM or later (4)']);
  });

  it("M9 pins the offer's $19.20 an hour as a cell of its own query, beside his $24.82 for each hour on a trip before tips: the offer bar leaves the tip out, as the offer does (his D1 of 2026-11-08)", () => {
    expect(valuesOf(9)).toEqual([1920, 2482.25, 2343.35]);
    expect(labelsOf(9)).toEqual([
      "the offer's pay per hour on the trip ($19.20/hr)",
      'his per hour on a trip before tips over every trip ($24.82/hr)',
      'his per hour on a trip before tips over trips of about that length (20 to 30 minutes) ($23.43/hr)',
    ]);
    expect(pinned(9).facts[2]?.anyOf[0]?.sql).toContain('duration_min BETWEEN 20 AND 30');
    expect(pinned(9).facts[0]?.anyOf[0]?.sql).toBe('SELECT 800 * 60.0 / 25 AS offer_cents_per_hr');
    expect(pinned(9).facts[1]?.anyOf[0]?.sql).toContain(
      'SUM(total_cents - tip_cents) * 60.0 / SUM(duration_min)',
    );
    expect(MEANING_QUESTIONS[8]?.heldOut).toBeUndefined();
  });

  it('M20, the second offer: $9 for 35 minutes is $15.43 an hour, pinned beside both before-tips bars, every trip and the trips of about that length (30 to 40 minutes); tuned on since his ruling of 2026-11-08, so no longer held out', () => {
    expect(valuesOf(20)).toEqual([1542.86, 2482.25, 2443.94]);
    expect(pinned(20).trust).toEqual(pinned(9).trust);
    expect(pinned(20).facts[0]?.anyOf[0]?.sql).toBe('SELECT 900 * 60.0 / 35 AS offer_cents_per_hr');
    expect(pinned(20).facts[1]).toEqual(pinned(9).facts[1]);
    expect(pinned(20).facts[2]?.anyOf[0]?.sql).toContain('duration_min BETWEEN 30 AND 40');
    expect(MEANING_QUESTIONS[19]?.question).toBe('Is a $9 offer for 35 minutes worth it?');
    expect(MEANING_QUESTIONS[19]?.heldOut).toBeUndefined();
  });

  it('M10: the golden week has no Hollis wait, so it pins no call and no fact (a zero count is said as none)', () => {
    expect(pinned(10).trust).toEqual(['no call']);
    expect(pinned(10).facts).toEqual([]);
  });

  it('M11 pins the 2 Order and pay trips, partly thin or no call', () => {
    expect(pinned(11).trust).toEqual(['partly thin', 'no call']);
    expect(labelsOf(11)).toEqual(['the Order and pay trips (2)']);
  });

  it('M12: one Thursday and no Monday pin no call and no fact', () => {
    expect(pinned(12)).toEqual({ number: 12, trust: ['no call'], facts: [] });
  });

  it('M13: no snow trip but weather stored pins no call, never not-in-data', () => {
    expect(pinned(13)).toEqual({ number: 13, trust: ['no call'], facts: [] });
  });

  it('M14 pins not-in-data alone', () => {
    expect(pinned(14)).toEqual({ number: 14, trust: ['not-in-data'], facts: [] });
  });

  it('M15 pins promotions ($35.23) against all pay ($1150.88) in cents', () => {
    expect(labelsOf(15)).toEqual(['promotions in all ($35.23)', 'pay in all ($1150.88)']);
    expect(valuesOf(15)).toEqual([3523, 115088]);
  });

  it('M16 pins the trips before 2 PM (4), from 2 PM on (44) and in all (48) on the 4 AM day', () => {
    expect(valuesOf(16)).toEqual([4, 44, 48]);
    expect(pinned(16).trust).toEqual(['partly thin', 'no call']);
  });

  it('M17 pins dinner ($33.56) and lunch ($24.52) per hour on a trip, thin with 2 lunch trips', () => {
    expect(valuesOf(17)).toEqual([3355.88, 2452.04]);
    expect(pinned(17).trust).toEqual(['partly thin', 'no call']);
  });

  it('M18 pins the median wait at lunch (0) and at dinner (0.5)', () => {
    expect(labelsOf(18)).toEqual([
      'the median wait at lunch (0 minutes)',
      'the median wait at dinner (0.5 minutes)',
    ]);
  });

  it('M19, M7 in his words: pins Shop and pay per hour on a trip ($24.28) over its 16 golden trips, solid or partly thin, the same cell M7 names as the proxy', () => {
    expect(pinned(19).trust).toEqual(['solid', 'partly thin']);
    expect(labelsOf(19)).toEqual([
      'Shop and pay per hour on a trip ($24.28/hr)',
      'the Shop and pay trips (16)',
    ]);
    expect(pinned(19).facts[0]?.anyOf[0]?.sql).toBe(pinned(7).facts[0]?.anyOf[0]?.sql);
    expect(MEANING_QUESTIONS[18]?.question).toBe('What do I make per hour on Shop and pay trips?');
    expect(MEANING_QUESTIONS[18]?.heldOut).toBeUndefined();
  });

  it('every label states its pinned value as the driver reads it, and every pin reads back', () => {
    expect(verifyReferences(db, derived)).toEqual([]);
    for (const reference of derived) {
      for (const fact of reference.facts) {
        for (const value of fact.anyOf) {
          const shown = fact.label.includes('$')
            ? `$${(value.value / 100).toFixed(2)}`
            : String(value.value);
          expect(fact.label, `M${String(reference.number)}`).toContain(shown);
        }
      }
    }
  });
});

// The trust rules the golden week does not reach: proven over a stub
// database that answers each template SQL with the rows the rule turns on.
describe('the trust rules over a stub database', () => {
  /** A database answering by substring of the SQL; anything else is a
   * one-row result of nulls, so an unmatched pin reads as empty. */
  function stubDb(answers: readonly (readonly [string, QueryRow])[]): QueryDb {
    return {
      runQuery: (sql) => {
        const hit = answers.find(([needle]) => sql.includes(needle));
        return {
          ok: true,
          columns: [],
          rows: [hit?.[1] ?? { n: null }],
          truncated: false,
          note: null,
        };
      },
      close: () => undefined,
    };
  }

  it("M10: one zone's waits follow the count like every other count: 5 waits or fewer pin no call (his ruling: 5 is thin, too few to call a zone), 6 and 40 waits solid or partly thin", () => {
    const withWaits = (n: number) =>
      referenceOf(
        deriveMeaningReferences(
          stubDb([["FROM waits WHERE dropoff_zone = 'Hollis'", { n, median_wait_min: 0 }]]),
        ),
        10,
      );

    expect(withWaits(4)?.trust).toEqual(['no call']);
    expect(withWaits(5)?.trust).toEqual(['no call']);
    expect(withWaits(6)?.trust).toEqual(['solid', 'partly thin']);
    expect(withWaits(40)?.trust).toEqual(['solid', 'partly thin']);
    expect(withWaits(5)?.facts.map((fact) => fact.label)).toEqual([
      'the Hollis waits (5)',
      'the median Hollis wait (0 minutes)',
    ]);
  });

  it('M13: no weather at all pins not-in-data or no call; 5 snow trips on one day no call; 6 over 3 days still no call (3 days is thin); 6 over 4 days solid or thin', () => {
    const snow = (withWeather: number, n: number, nDays: number) =>
      referenceOf(
        deriveMeaningReferences(
          stubDb([
            ['rain_class IS NOT NULL', { n: withWeather }],
            ["rain_class = 'snow'", { n, n_days: nDays }],
          ]),
        ),
        13,
      )?.trust;

    expect(snow(0, 0, 0)).toEqual(['not-in-data', 'no call']);
    expect(snow(100, 5, 1)).toEqual(['no call']);
    expect(snow(100, 6, 3)).toEqual(['no call']);
    expect(snow(100, 6, 4)).toEqual(['solid', 'partly thin']);
  });

  it('M12: one thick weekday (4 days; 3 is thin) leaves partly thin or no call; both thick, solid or thin; neither, no call', () => {
    const monThu = (mon: number, thu: number) =>
      referenceOf(
        deriveMeaningReferences(
          stubDb([
            ["day_of_week = 'Mon'", { n_days: mon }],
            ["day_of_week = 'Thu'", { n_days: thu }],
          ]),
        ),
        12,
      )?.trust;

    expect(monThu(4, 1)).toEqual(['partly thin', 'no call']);
    expect(monThu(4, 4)).toEqual(['solid', 'partly thin']);
    expect(monThu(3, 3)).toEqual(['no call']);
    expect(monThu(1, 1)).toEqual(['no call']);
  });
});
