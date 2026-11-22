import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { QueryDb } from '../../src/agent/queryDb.js';
import { checkBrief } from '../../src/summary/brief.js';
import { factSheetOf } from '../../src/summary/factSheet.js';
import type { RankedGroup } from '../../src/summary/rankings.js';
import { renderBrief } from '../../src/summary/renderBrief.js';
import { weeklySummaryOf, type WeeklySummary } from '../../src/summary/weeklySummary.js';
import { validBriefInput } from './briefFixture.js';
import { FIXTURE_WEEK, openFixtureDb } from './weeksFixture.js';

// The keep-doing line (his pick of 2026-11-22: code builds the list, so it
// is the same every run and the model's wording cannot drop a group).

describe('renderBrief: the keep-doing line', () => {
  let db: QueryDb;
  let summary: WeeklySummary;
  beforeAll(() => {
    db = openFixtureDb();
    summary = weeklySummaryOf(db, FIXTURE_WEEK);
  });
  afterAll(() => {
    db.close();
  });

  /** The group with more than 5 trips before the week and in it, at its usual. */
  const heldUp = (group: RankedGroup): RankedGroup => {
    const figures = { ...group.record, trips: 10 };
    return { ...group, before: figures, week: figures };
  };

  it('unit: prints the groups that held up under "What stood out?", a time of day with its hours, a whole borough as "all of Brooklyn"', () => {
    const sheet = factSheetOf({
      ...summary,
      zones: {
        ...summary.zones,
        ranked: summary.zones.ranked.map((group) =>
          group.quality === 'borough-wide' ? heldUp(group) : group,
        ),
      },
      bands: {
        ...summary.bands,
        ranked: summary.bands.ranked.map((group) =>
          group.name === 'lunch' ? heldUp(group) : group,
        ),
      },
    });
    const check = checkBrief(validBriefInput(sheet), sheet);
    if (!check.ok) throw new Error(check.problems.join('; '));

    const lines = renderBrief(check.brief, sheet).split('\n');

    expect(lines.slice(5, 9)).toStrictEqual([
      'What stood out?',
      '  You sat 300 minutes online with no trip against a usual 100, 200 minutes more.',
      '  Keep doing: all of Brooklyn, lunch (11-13).',
      '',
    ]);
  });
});
