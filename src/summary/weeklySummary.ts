import type { QueryDb } from '../agent/queryDb.js';
import { rankingOf, type Ranking } from './rankings.js';
import { trendOf, weekNumbersOf, weekStartsOf, type Trend, type WeekNumbers } from './weekFacts.js';

// One week's summary as facts (milestone 6, his words of 2026-11-15: how
// much he made that week, what is trending, where he makes the most, which
// trip types and which time of day rank highest). Computed by code from the
// read model the chat queries (his D1 of 2026-11-19): no model is called,
// so the same store always gives the same summary. render.ts turns the
// facts into his lines.

export interface WeeklySummary {
  readonly numbers: WeekNumbers;
  readonly trend: Trend;
  /** The worked weeks of the record, the week itself included. */
  readonly weeksOnRecord: number;
  readonly zones: Ranking;
  readonly types: Ranking;
  readonly bands: Ranking;
}

/** The summary of the week that starts on `weekStart`, over the record as
 * it stood when that week closed. Refuses a week the store does not hold. */
export function weeklySummaryOf(db: QueryDb, weekStart: string): WeeklySummary {
  const numbers = weekNumbersOf(db, weekStart);
  return {
    numbers,
    trend: trendOf(db, weekStart),
    weeksOnRecord: weekStartsOf(db).filter((start) => start <= weekStart).length,
    zones: rankingOf(db, 'zone', weekStart),
    types: rankingOf(db, 'type', weekStart),
    bands: rankingOf(db, 'band', weekStart),
  };
}
