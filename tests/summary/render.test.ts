import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { QueryDb } from '../../src/agent/queryDb.js';
import type { RankedGroup } from '../../src/summary/rankings.js';
import { renderWeeklySummary } from '../../src/summary/render.js';
import { weeklySummaryOf } from '../../src/summary/weeklySummary.js';
import { FIXTURE_WEEK, openFixtureDb } from './weeksFixture.js';

// The summary as he reads it. The figures are the fixture's, added up by
// hand in weeksFixture.ts; the tests of weekFacts and rankings hold the
// numbers, these hold the lines and the trust words.

const FIXTURE_WEEK_TEXT = `Weekly summary: week 2026-04-06 to 2026-04-13, 5 days worked

1. The week
   $450.00: fare $300.00, promotions $50.00, tips $100.00.
   25 h 0 m online, $18.00 for each hour online ($16.00 without promotions).
   300 minutes online with no trip.
   9 trips, $24.00 for each hour on a trip.
   Trust: solid - 5 days (the week)

2. Trending (against the 4 worked weeks before: 2026-03-02, 2026-03-09, 2026-03-16, 2026-03-30; no week of 2026-03-23 in your record)
   Pay for the week: down 10% ($450.00 against $500.00 a week).
   For each hour online: down 10% ($18.00 against $20.00).
   Online with no trip: 300 minutes against 100 a week.
   Trust: solid - 21 days (the week and the 4 weeks before)

3. Where you make the most (dropoff zones over your 5 weeks, by pay for each hour on a trip; a zone is where a trip ended)
   1. Astoria (neighborhood): $30.00/hr, $120.00 over 8 trips. This week: $24.00/hr over 6 trips.
   2. Hollis (neighborhood): $27.00/hr, $54.00 over 6 trips. This week: 2 trips, too few to rate.
   3. Brooklyn (borough-wide: the whole borough as one zone): $20.00/hr, $120.00 over 6 trips. This week: none.
   Too few trips to rank: Forest Hills (neighborhood), 3 trips.
   Reported, never ranked (not a place you can choose): NYC (borough unknown), 7 trips; Newtown Test (a locality not seen before), 1 trip; no dropoff zone read, 1 trip.
   Trust: partly thin: 1 of 4 - 23 trips (the zones you can choose)

4. Delivery types (over your 5 weeks, by pay for each hour on a trip, before tips beside it)
   1. Courier: $27.00/hr ($27.00 before tips), $54.00 over 6 trips. This week: 2 trips, too few to rate.
   2. EATS Delivery: $24.71/hr ($22.82 before tips), $210.00 over 17 trips. This week: $23.43/hr over 7 trips.
   3. Shop and pay: $20.00/hr ($20.00 before tips), $120.00 over 6 trips. This week: none.
   Too few trips to rank: Order and pay, 3 trips.
   Trust: partly thin: 1 of 4 - 32 trips (every trip type)

5. Time of day (over your 5 weeks, by pay for each hour on a trip; a band is the hours a trip started in)
   1. morning (4-10): $27.00/hr, $54.00 over 6 trips. This week: 2 trips, too few to rate.
   2. lunch (11-13): $24.71/hr, $210.00 over 17 trips. This week: $23.43/hr over 7 trips.
   3. dinner (17-20): $20.00/hr, $120.00 over 6 trips. This week: none.
   Too few trips to rank: afternoon (14-16), 3 trips.
   Trust: partly thin: 1 of 4 - 32 trips (every time of day)`;

describe('the weekly summary as he reads it', () => {
  let db: QueryDb;
  beforeAll(() => {
    db = openFixtureDb();
  });
  afterAll(() => {
    db.close();
  });

  function textOf(weekStart: string): string {
    return renderWeeklySummary(weeklySummaryOf(db, weekStart));
  }

  function sectionOf(text: string, number: number): string {
    const section = text.split('\n\n').find((part) => part.startsWith(`${String(number)}. `));
    if (section === undefined) throw new Error(`no section ${String(number)}`);
    return section;
  }

  it('prints the five sections of a week with weeks before it, each ending with its trust line', () => {
    expect(textOf(FIXTURE_WEEK)).toBe(FIXTURE_WEEK_TEXT);
  });

  it('a week landed with no online minutes says its hourly rate is unknown, never $0.00, and still prints the money and the trips', () => {
    const db = openFixtureDb(undefined, [FIXTURE_WEEK]);
    try {
      const text = renderWeeklySummary(weeklySummaryOf(db, FIXTURE_WEEK));

      expect(text).toContain('$450.00: fare $300.00, promotions $50.00, tips $100.00.');
      expect(text).toContain(
        "Hours online and pay for each hour online: unknown, 5 of this week's days have no online minutes.",
      );
      expect(text).toContain(
        'For each hour online, and online with no trip: unknown this week, it has days with no online minutes.',
      );
      expect(text).not.toContain('0 h 0 m online');
      expect(text).not.toContain('no rate for each hour online');
    } finally {
      db.close();
    }
  });

  it('says which weeks the usual hourly rate leaves out when one of them has no online minutes', () => {
    const db = openFixtureDb(undefined, ['2026-03-16']);
    try {
      const text = renderWeeklySummary(weeklySummaryOf(db, FIXTURE_WEEK));

      expect(text).toContain(
        'The usual for each hour online reads 3 of those weeks: 2026-03-16 has no online minutes.',
      );
    } finally {
      db.close();
    }
  });

  it('holds the hourly rate to no usual when fewer than 3 of the weeks before have online minutes: one week is not a usual hour', () => {
    const db = openFixtureDb(undefined, ['2026-03-09', '2026-03-16']);
    try {
      const text = renderWeeklySummary(weeklySummaryOf(db, FIXTURE_WEEK));

      expect(text).toContain(
        'For each hour online, and online with no trip: no usual to hold them to, only 2 of the weeks before have online minutes and it takes 3.',
      );
      expect(text).toContain('Pay for the week: down 10% ($450.00 against $500.00 a week).');
    } finally {
      db.close();
    }
  });

  it('the first week of a record reads as a first week: no trend, and the rankings are that week alone', () => {
    const text = textOf('2026-03-02');

    expect(sectionOf(text, 2)).toBe(
      [
        '2. Trending',
        '   This is the first week in your record, so there is nothing to hold it against yet.',
        '   Trust: no call - 0 weeks (before this one)',
      ].join('\n'),
    );
    expect(sectionOf(text, 4)).toBe(
      [
        '4. Delivery types (over this week alone, the first in your record, by pay for each hour on a trip, before tips beside it)',
        '   No ranking yet: fewer than two trip types have more than 5 trips.',
        '   Too few trips to rank: EATS Delivery, 3 trips; Shop and pay, 3 trips.',
        '   Trust: no call - 6 trips (every trip type)',
      ].join('\n'),
    );
    expect(text).not.toContain('This week:');
  });

  it('with two worked weeks before, says too few weeks for a trend and names them', () => {
    expect(sectionOf(textOf('2026-03-16'), 2)).toBe(
      [
        '2. Trending',
        '   Too few weeks for a trend: 2 worked weeks before this one (2026-03-02, 2026-03-09), and it takes 3.',
        '   Trust: no call - 2 weeks (before this one)',
      ].join('\n'),
    );
  });

  it('one thick group is reported without a rank, and the ranking says there is none', () => {
    expect(sectionOf(textOf('2026-03-16'), 3)).toBe(
      [
        '3. Where you make the most (dropoff zones over your 3 weeks, by pay for each hour on a trip; a zone is where a trip ended)',
        '   No ranking yet: fewer than two zones have more than 5 trips.',
        '   Brooklyn (borough-wide: the whole borough as one zone): $20.00/hr, $120.00 over 6 trips. This week: none.',
        '   Too few trips to rank: Hollis (neighborhood), 4 trips; Astoria (neighborhood), 2 trips.',
        '   Reported, never ranked (not a place you can choose): NYC (borough unknown), 4 trips; no dropoff zone read, 1 trip.',
        '   Trust: no call - 12 trips (the zones you can choose)',
      ].join('\n'),
    );
  });

  it('a week of 3 or fewer days is thin: the money is exact, the hourly rate too thin to read as a pattern', () => {
    const summary = weeklySummaryOf(db, FIXTURE_WEEK);

    const text = renderWeeklySummary({
      ...summary,
      numbers: { ...summary.numbers, daysWorked: 3 },
    });

    expect(sectionOf(text, 1).split('\n').slice(-2)).toStrictEqual([
      '   3 days is too few to read the hourly rate as a pattern; the money is exact.',
      '   Trust: partly thin: 1 of 2 - 3 days (the week)',
    ]);
    expect(sectionOf(text, 2).split('\n').at(-1)).toBe(
      '   Trust: partly thin: 1 of 2 - 19 days (the week and the 4 weeks before)',
    );
  });

  it('a pay or rate under half a percent from the weeks before reads level, a rise reads up, and half a percent rounds the same way up or down', () => {
    const summary = weeklySummaryOf(db, FIXTURE_WEEK);

    const text = renderWeeklySummary({
      ...summary,
      numbers: { ...summary.numbers, totalCents: 50100, perHrOnlineCents: 2500 },
    });

    expect(sectionOf(text, 2)).toContain(
      '   Pay for the week: level ($501.00 against $500.00 a week).',
    );
    expect(sectionOf(text, 2)).toContain(
      '   For each hour online: up 25% ($25.00 against $20.00).',
    );
    const half = (totalCents: number): string =>
      sectionOf(
        renderWeeklySummary({ ...summary, numbers: { ...summary.numbers, totalCents } }),
        2,
      );
    expect(half(50250)).toContain('   Pay for the week: up 1% ($502.50 against $500.00 a week).');
    expect(half(49750)).toContain('   Pay for the week: down 1% ($497.50 against $500.00 a week).');
  });

  it('a week of 5 or fewer trips prints its trips and no rate for each hour on a trip, and the trust line counts it thin', () => {
    const summary = weeklySummaryOf(db, FIXTURE_WEEK);

    const text = renderWeeklySummary({
      ...summary,
      numbers: { ...summary.numbers, trips: 2, perHrOnTripCents: 2000 },
    });

    expect(sectionOf(text, 1).split('\n').slice(-2)).toStrictEqual([
      '   2 trips, too few to rate for each hour on a trip.',
      '   Trust: partly thin: 1 of 2 - 5 days (the week)',
    ]);
  });

  it('one thick group and no thin one is still no ranking, so no call', () => {
    const summary = weeklySummaryOf(db, FIXTURE_WEEK);
    const [only] = summary.types.ranked;
    if (only === undefined) throw new Error('the fixture ranks trip types');

    const text = renderWeeklySummary({
      ...summary,
      types: { ranked: [only], thin: [], apart: [] },
    });

    expect(sectionOf(text, 4).split('\n').slice(1, 2)).toStrictEqual([
      '   No ranking yet: fewer than two trip types have more than 5 trips.',
    ]);
    expect(sectionOf(text, 4).split('\n').at(-1)).toBe(
      '   Trust: no call - 6 trips (every trip type)',
    );
  });

  it('lists the first twelve of a long ranking and the first five of a long report, and counts the rest', () => {
    const summary = weeklySummaryOf(db, FIXTURE_WEEK);
    const group = (name: string, trips: number): RankedGroup => ({
      name,
      quality: 'neighborhood',
      record: { trips, perHrOnTripCents: 2000, perHrOnTripNoTipCents: 1800, totalCents: 10000 },
      week: null,
      before: null,
    });
    const names = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
    const many = [...names, ...names.map((name) => `${name}2`)];

    const text = renderWeeklySummary({
      ...summary,
      zones: {
        ranked: many.map((name) => group(name, 10)),
        thin: names.map((name) => group(`thin ${name}`, 2)),
        apart: [],
      },
    });

    const lines = sectionOf(text, 3).split('\n');
    expect(lines.filter((line) => /^ {3}\d+\. /.test(line))).toHaveLength(12);
    expect(lines).toContain('   and 2 more zones with more than 5 trips.');
    expect(lines).toContain(
      '   Too few trips to rank: thin A (neighborhood), 2 trips; thin B (neighborhood), 2 trips; thin C (neighborhood), 2 trips; thin D (neighborhood), 2 trips; thin E (neighborhood), 2 trips; and 2 more zones, 4 trips.',
    );
    expect(lines.at(-1)).toBe(
      '   Trust: partly thin: 7 of 21 - 154 trips (the zones you can choose)',
    );
  });
});
