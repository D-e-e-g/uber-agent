import { describe, expect, it } from 'vitest';
import type { GroupFigures, RankedGroup, Ranking } from '../../src/summary/rankings.js';
import { recordStandingOf } from '../../src/summary/recordStanding.js';

// The record updated with the week (his round 9 of 2026-11-22: "after
// every week there should be an update on the summary of all the data"):
// who leads his whole record, and what the week changed at the top of it.

const figures = (cents: number, trips: number): GroupFigures => ({
  trips,
  perHrOnTripCents: cents,
  perHrOnTripNoTipCents: cents,
  totalCents: cents * trips,
});

/** A group by its record now and its record before the week (null: none). */
const group = (
  name: string,
  now: readonly [cents: number, trips: number],
  before: readonly [cents: number, trips: number] | null,
): RankedGroup => ({
  name,
  quality: null,
  record: figures(...now),
  week: null,
  before: before === null ? null : figures(...before),
});

/** A ranking of thick groups, best record rate first, as rankingOf gives it. */
const rankingOf = (...groups: readonly RankedGroup[]): Ranking => ({
  ranked: [...groups].sort(
    (a, b) => (b.record.perHrOnTripCents ?? 0) - (a.record.perHrOnTripCents ?? 0),
  ),
  thin: [],
  apart: [],
});

const changesOf = (ranking: Ranking): unknown =>
  recordStandingOf(ranking).changes?.map((change) => [
    change.group.name,
    change.before,
    change.now,
  ]);

describe('recordStandingOf: the leader of his record and what the week changed at the top', () => {
  it('unit: a leader that no longer leads is a change, with its old and new place; so is a group new to the top three', () => {
    const ranking = rankingOf(
      group('Flushing', [2418, 18], [2614, 14]),
      group('Forest Hills', [2612, 8], [2612, 8]),
      group('Astoria', [2518, 10], [2518, 10]),
      group('Corona', [2459, 6], [2700, 4]),
      group('Brooklyn', [2388, 112], [2412, 100]),
    );

    expect(recordStandingOf(ranking).leader?.name).toBe('Forest Hills');
    // Corona had 4 trips before the week: too few to be ranked then, so it is new.
    expect(changesOf(ranking)).toStrictEqual([
      ['Flushing', 1, 4],
      ['Corona', null, 3],
    ]);
  });

  it('unit: the same top is no change, whatever moved below it', () => {
    const ranking = rankingOf(
      group('dinner', [2609, 92], [2609, 92]),
      group('afternoon', [2400, 60], [2455, 53]),
      group('late', [2374, 60], [2374, 60]),
      group('lunch', [2165, 66], [2100, 54]),
      group('morning', [2102, 62], [2124, 45]),
    );

    expect(changesOf(ranking)).toStrictEqual([]);
  });

  it('unit: a group that moved up into the top three is a change; a new leader from the top three is told by the old one', () => {
    const ranking = rankingOf(
      group('A', [3000, 10], [2500, 9]),
      group('B', [2900, 10], [3100, 9]),
      group('C', [2800, 10], [2000, 9]),
      group('D', [2700, 10], [2700, 10]),
      group('E', [2600, 10], [2600, 10]),
    );

    // Before: B, D, E, A, C. Now: A, B, C, D, E.
    expect(changesOf(ranking)).toStrictEqual([
      ['B', 1, 2],
      ['A', 4, 1],
      ['C', 5, 3],
    ]);
  });

  it('unit: with no ranking before the week there is nothing to hold it against', () => {
    const ranking = rankingOf(group('A', [3000, 10], [3000, 9]), group('B', [2900, 6], [2900, 5]));

    expect(recordStandingOf(ranking).leader?.name).toBe('A');
    expect(recordStandingOf(ranking).changes).toBeNull();
  });

  it('unit: one group alone is no ranking, so no leader and no change', () => {
    const standing = recordStandingOf(rankingOf(group('Brooklyn', [2000, 14], [2000, 9])));

    expect(standing).toStrictEqual({ leader: null, changes: null });
  });
});
