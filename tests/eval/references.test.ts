import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadGoldenSource } from '../agent/goldenSource.js';
import { recordSource, type RecordOptions } from '../recommend/recordFixture.js';
import { buildDataset, type DatasetSource } from '../../src/agent/dataset.js';
import { openQueryDb, type QueryDb } from '../../src/agent/queryDb.js';
import { TRUST_WORDS } from '../../src/agent/protocol.js';
import { GOLDEN_WEB_DATA_DIR } from '../../src/config.js';
import { shiftIsoDate } from '../../src/weather/localTime.js';
import { CAPABILITY_QUESTIONS } from '../../src/eval/capability.js';
import {
  deriveReferences,
  loadReferences,
  matchesPinned,
  referenceOf,
  verifyReferences,
  type PinnedValue,
  type QuestionReference,
} from '../../src/eval/references.js';

// The reference pins (M5 Task 15; per dataset from 2026-10-16): the
// committed golden-web/references.json is the reference run's bar in CI.
// Every pinned value is read back from the golden-web database by its own
// SQL, so a pin cannot drift from the data it claims to describe, and the
// file equals what the templates derive today, so the committed pins cannot
// drift from the code that writes them. His real snapshots carry the same
// shape outside git and are verified the same way before each reference
// run (capabilityCommand).

let db: QueryDb;
let committed: readonly QuestionReference[];

beforeAll(async () => {
  db = openQueryDb(buildDataset([await loadGoldenSource()]));
  const set = await loadReferences(GOLDEN_WEB_DATA_DIR);
  if (set === null) throw new Error('golden-web carries no references.json');
  committed = set.questions;
});

afterAll(() => {
  db.close();
});

describe('golden-web/references.json: the committed pins verified against the golden-web db', () => {
  it('has one entry per capability question, in question order', () => {
    // Assert
    expect(committed.map((reference) => reference.number)).toEqual(
      CAPABILITY_QUESTIONS.map((question) => question.number),
    );
  });

  it('every pinned value reads back from the data by its own SQL', () => {
    // Assert
    expect(verifyReferences(db, committed)).toEqual([]);
  });

  it('equals what the templates derive from the data today, so the file and the code cannot drift apart', () => {
    // Assert
    expect(deriveReferences(db)).toEqual(committed);
  });

  it('every pinned trust word is one of the four, and the trick question pins not-in-data alone', () => {
    // Assert
    for (const reference of committed) {
      expect(reference.trust.length).toBeGreaterThan(0);
      for (const word of reference.trust) expect(TRUST_WORDS).toContain(word);
    }
    expect(referenceOf(committed, 11)?.trust).toEqual(['not-in-data']);
    expect(referenceOf(committed, 11)?.facts).toEqual([]);
  });

  it('where a question pins its structural trust, the golden-week words are within it', () => {
    // Assert
    for (const question of CAPABILITY_QUESTIONS) {
      if (question.expectedTrust === undefined) continue;
      for (const word of referenceOf(committed, question.number)?.trust ?? []) {
        expect(question.expectedTrust).toContain(word);
      }
    }
  });

  it('the change-to-try question pins no number and every word the rows can give: no question bars solid', () => {
    // Assert
    expect(referenceOf(committed, 10)?.facts).toEqual([]);
    expect(referenceOf(committed, 10)?.trust).toEqual(['solid', 'partly thin', 'no call']);
  });

  it('pins the facts the golden week settled on: Saturday, the 18-20 window, Brooklyn, four rain runs', () => {
    // Assert: the leaders the templates find are the week's hand-checked ones
    expect(referenceOf(committed, 1)?.facts[0]?.label).toContain(
      "Sat's real shift $/hr ($41.98/hr",
    );
    expect(referenceOf(committed, 2)?.facts[0]?.label).toContain('the 18-20 window');
    expect(referenceOf(committed, 3)?.facts[0]?.label).toContain('Brooklyn (borough-wide)');
    expect(referenceOf(committed, 7)?.facts[0]?.anyOf[0]?.value).toBe(4);
    expect(referenceOf(committed, 7)?.trust).toEqual(['no call']);
  });

  it('every label states its pinned values as the driver reads them: cents as dollars, a share as a percent, a count as is', () => {
    // Arrange
    const asPrinted = (pinned: PinnedValue): string => {
      if (pinned.column.endsWith('share'))
        return `${(pinned.value * 100).toFixed(1).replace(/\.0$/, '')}%`;
      if (pinned.column.includes('cents')) return `$${(pinned.value / 100).toFixed(2)}`;
      return String(pinned.value);
    };

    // Assert
    for (const fact of committed.flatMap((reference) => reference.facts)) {
      for (const pinned of fact.anyOf) expect(fact.label).toContain(asPrinted(pinned));
    }
  });
});

describe('verifyReferences: a pin the data does not hold is named', () => {
  it('reports the question, the label, the pinned value and the cell', () => {
    // Arrange: Saturday's rate pinned one cent per hour off
    const saturday = referenceOf(committed, 1);
    const fact = saturday?.facts[0];
    const pinned = fact?.anyOf[0];
    if (saturday === undefined || fact === undefined || pinned === undefined) {
      throw new Error('Q1 pins nothing');
    }
    const stale: QuestionReference = {
      ...saturday,
      facts: [{ ...fact, anyOf: [{ ...pinned, value: pinned.value + 1 }] }],
    };

    // Act
    const problems = verifyReferences(db, [stale]);

    // Assert
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('Q1 ');
    expect(problems[0]).toContain(`pinned ${String(pinned.value + 1)}`);
  });

  it('matches a cell that rounds to the pin at its written decimals: a rate rounding to a whole number, an exact tie, a share at four decimals, a count', () => {
    // Arrange
    const pin = (value: number, decimals: number): PinnedValue => ({
      sql: '',
      column: '',
      value,
      decimals,
    });

    // Assert
    expect(matchesPinned(4198.234, pin(4198.23, 2))).toBe(true);
    expect(matchesPinned(4198.236, pin(4198.23, 2))).toBe(false);
    expect(matchesPinned(3500.004, pin(3500, 2))).toBe(true);
    expect(matchesPinned(3492.225, pin(3492.23, 2))).toBe(true);
    expect(matchesPinned(0.07004, pin(0.07, 4))).toBe(true);
    expect(matchesPinned(0.0709, pin(0.07, 4))).toBe(false);
    expect(matchesPinned(183, pin(183, 0))).toBe(true);
    expect(matchesPinned(183.4, pin(183, 0))).toBe(true);
    expect(matchesPinned(184, pin(183, 0))).toBe(false);
    expect(matchesPinned(null, pin(183, 0))).toBe(false);
  });
});

// The rain question's words come from the rows, in two layers. The rain
// trips in all must be more than 5 on more than 3 days before any word but
// no call or partly thin is honest. Past that, the chat's rain rule
// compares rain with dry inside one day of the week and one time of day:
// while no such group has thick rain rows AND thick dry rows to set them
// against, an answer that rests on those rows honestly reads no call, so no
// call passes too (his ruling of 2026-11-25).
describe('the rain question on a six-week record', () => {
  const SATURDAYS = ['2026-03-07', '2026-03-14', '2026-03-28', '2026-04-11'];
  const SIX_WEEKS_IN_DAYS = 42;

  /** The same record six weeks on, every day dry: the days of the week
   * are kept, so its 4 Saturdays are 4 more Saturdays. */
  function sixWeeksOnAndDry(): DatasetSource {
    const source = recordSource({ rainDays: [] });
    const on = (date: string): string => shiftIsoDate(date, SIX_WEEKS_IN_DAYS);
    return {
      label: 'six weeks on',
      store: {
        runs: source.store.runs.map((run) => ({ ...run, earningsDate: on(run.earningsDate) })),
        days: source.store.days.map((day) => ({ ...day, date: on(day.date) })),
        weeks: source.store.weeks.map((week) => ({
          ...week,
          weekStart: on(week.weekStart),
          weekEnd: on(week.weekEnd),
        })),
      },
      weather: source.weather.map((hour) => ({ ...hour, date: on(hour.date) })),
    };
  }

  function rainTrust(
    options: RecordOptions = {},
    more: readonly DatasetSource[] = [],
  ): readonly string[] | undefined {
    const record = openQueryDb(buildDataset([recordSource(options), ...more]));
    try {
      return referenceOf(deriveReferences(record), 7)?.trust;
    } finally {
      record.close();
    }
  }

  it('lets no call pass beside solid and partly thin when the rain trips are thick in all (19 on 4 days) and thin in every day of the week and time of day (6 or 7 trips on 2 days each)', () => {
    expect(rainTrust()).toEqual(['solid', 'partly thin', 'no call']);
  });

  it('expects solid or partly thin once one day of the week and time of day has thick rain and thick dry to compare: 12 rainy Saturday morning trips on 4 Saturdays against 12 dry ones on 4 more', () => {
    expect(rainTrust({ rainDays: SATURDAYS }, [sixWeeksOnAndDry()])).toEqual([
      'solid',
      'partly thin',
    ]);
  });

  it('still lets no call pass when the thick rain group has no dry trips to set it against: every Saturday rainy', () => {
    expect(rainTrust({ rainDays: SATURDAYS })).toEqual(['solid', 'partly thin', 'no call']);
  });

  it('holds a group to both limits: 5 rainy Saturday morning trips on 4 Saturdays, or 9 on 3 Saturdays, are not a thick group, though the rain trips in all are thick', () => {
    const dry = [sixWeeksOnAndDry()];
    // 7 of the 12 Saturday morning trips left out: 1, 1, 1 and 2 remain.
    const fiveTrips: RecordOptions = {
      rainDays: SATURDAYS,
      withoutTrips: [
        ['2026-03-07', '8:35 AM'],
        ['2026-03-07', '9:20 AM'],
        ['2026-03-14', '8:40 AM'],
        ['2026-03-14', '9:30 AM'],
        ['2026-03-28', '8:30 AM'],
        ['2026-03-28', '9:12 AM'],
        ['2026-04-11', '9:20 AM'],
      ],
    };
    // Rain on 3 Saturdays and a Wednesday: 4 rain days in all, 3 of them Saturdays.
    const threeSaturdays: RecordOptions = { rainDays: [...SATURDAYS.slice(0, 3), '2026-03-04'] };

    expect(rainTrust(fiveTrips, dry)).toEqual(['solid', 'partly thin', 'no call']);
    expect(rainTrust(threeSaturdays, dry)).toEqual(['solid', 'partly thin', 'no call']);
  });

  it('keeps the limits on the rain trips in all: rain on 3 days is partly thin or no call, and 3 rain trips are no call', () => {
    expect(rainTrust({ rainDays: ['2026-03-04', '2026-03-07', '2026-03-11'] })).toEqual([
      'partly thin',
      'no call',
    ]);
    expect(rainTrust({ rainDays: ['2026-04-06'] })).toEqual(['no call']);
  });
});
