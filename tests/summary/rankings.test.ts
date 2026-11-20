import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { QueryDb } from '../../src/agent/queryDb.js';
import { rankingOf, type RankedGroup } from '../../src/summary/rankings.js';
import { FIXTURE_WEEK, openFixtureDb } from './weeksFixture.js';

/** A group as a test reads it: its name, record rate and trips, and the
 * week's trips (null when it had none). */
function briefOf(
  group: RankedGroup,
): readonly [string | null, number | null, number, number | null] {
  return [group.name, group.record.perHrOnTripCents, group.record.trips, group.week?.trips ?? null];
}

describe('rankings (unit: ranking)', () => {
  let db: QueryDb;
  beforeAll(() => {
    db = openFixtureDb();
  });
  afterAll(() => {
    db.close();
  });

  it('ranks the zones he can choose by pay per hour on a trip over his record, thick ones only', () => {
    const zones = rankingOf(db, 'zone', FIXTURE_WEEK);

    expect(zones.ranked.map(briefOf)).toStrictEqual([
      ['Astoria', 3000, 8, 6],
      ['Hollis', 2700, 6, 2],
      ['Brooklyn', 2000, 6, null],
    ]);
    expect(zones.ranked.map((group) => group.quality)).toStrictEqual([
      'neighborhood',
      'neighborhood',
      'borough-wide',
    ]);
  });

  it('a thin zone is reported and never ranked, however well it paid', () => {
    const zones = rankingOf(db, 'zone', FIXTURE_WEEK);

    expect(zones.thin.map(briefOf)).toStrictEqual([['Forest Hills', 6000, 3, null]]);
    expect(zones.ranked.map((group) => group.name)).not.toContain('Forest Hills');
  });

  it('a zone he cannot choose is reported apart, thick or not: borough unknown, a locality never seen, a dropoff no zone was read from', () => {
    const zones = rankingOf(db, 'zone', FIXTURE_WEEK);

    expect(
      zones.apart.map((group) => [group.name, group.quality, group.record.trips]),
    ).toStrictEqual([
      ['NYC (borough unknown)', 'ambiguous', 7],
      ['Newtown Test', 'unverified', 1],
      [null, null, 1],
    ]);
  });

  it("the week's own figure sits beside the record's: rate, trips and dollars of that week alone", () => {
    const [astoria] = rankingOf(db, 'zone', FIXTURE_WEEK).ranked;

    expect(astoria?.record).toStrictEqual({
      trips: 8,
      perHrOnTripCents: 3000,
      perHrOnTripNoTipCents: 2600,
      totalCents: 12000,
    });
    expect(astoria?.week).toStrictEqual({
      trips: 6,
      perHrOnTripCents: 2400,
      perHrOnTripNoTipCents: 2000,
      totalCents: 7200,
    });
  });

  it('ranks the trip types, the thin type reported apart from the ranking', () => {
    const types = rankingOf(db, 'type', FIXTURE_WEEK);

    expect(types.ranked.map(briefOf)).toStrictEqual([
      ['Courier', 2700, 6, 2],
      ['EATS Delivery', expect.closeTo(2470.59, 2), 17, 7],
      ['Shop and pay', 2000, 6, null],
    ]);
    expect(types.thin.map(briefOf)).toStrictEqual([['Order and pay', 6000, 3, null]]);
    expect(types.apart).toStrictEqual([]);
  });

  it('ranks his time-of-day bands by the hour a trip started', () => {
    const bands = rankingOf(db, 'band', FIXTURE_WEEK);

    expect(bands.ranked.map(briefOf)).toStrictEqual([
      ['morning', 2700, 6, 2],
      ['lunch', expect.closeTo(2470.59, 2), 17, 7],
      ['dinner', 2000, 6, null],
    ]);
    expect(bands.thin.map(briefOf)).toStrictEqual([['afternoon', 6000, 3, null]]);
  });

  it('the record ends with the week asked for: a later week is never read', () => {
    const zones = rankingOf(db, 'zone', '2026-03-16');

    // Up to 2026-03-16: Astoria 2 trips, Brooklyn 6, Hollis 4, NYC 4.
    expect(zones.ranked.map(briefOf)).toStrictEqual([['Brooklyn', 2000, 6, null]]);
    // Reported by trips, most first: a thin group is never put in rate order.
    expect(zones.thin.map(briefOf)).toStrictEqual([
      ['Hollis', 2700, 4, 4],
      ['Astoria', 4800, 2, null],
    ]);
    expect(zones.recordTrips).toBe(17);
  });

  it('counts the trips of the record behind the ranking', () => {
    expect(rankingOf(db, 'type', FIXTURE_WEEK).recordTrips).toBe(32);
  });
});
