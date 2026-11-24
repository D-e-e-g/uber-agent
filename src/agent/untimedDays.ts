import type { QueryDb } from './queryDb.js';
import type { GuardedResult } from './sampleSize.js';

// Days with no online minutes (a week landed from the website with none
// typed: his word of 2026-11-24). Such a day keeps its pay, so a query that
// aggregates the minutes over days or weeks without leaving it out sets
// its pay against minutes that never covered it: a rate nobody earned,
// about twice the real one when half the days are untimed. The prompt
// tells the model to read day_rates; this is the harness deciding:
//
// - the hazard is refused before it runs, with the two ways to write it
//   right;
// - a day_rates result carries a note saying how many days it leaves out,
//   so a total or a count read from it is not taken for the whole record.
//
// The SQL is read as text, like the sample-size guard: a filter the
// reader cannot see is refused, and the refusal says what to add.

const MINUTES = '(?:online_min|active_min|dead_min)';
const RAW_TABLE_PATTERN = /\b(?:from|join)\s+(?:days|weeks)\b/i;
const MINUTES_AGGREGATE_PATTERN = new RegExp(
  `\\b(?:sum|avg|total|min|max|median)\\s*\\([^)]*\\b${MINUTES}\\b`,
  'i',
);
const TIMED_FILTER_PATTERN = new RegExp(
  `\\b${MINUTES}\\s+is\\s+not\\s+null\\b|\\bonline_min\\s*>\\s*0\\b`,
  'i',
);
const DAY_RATES_PATTERN = /\b(?:from|join)\s+day_rates\b/i;

/** The day rows of the store with no online minutes. */
export function untimedDaysOf(db: QueryDb): number {
  const result = db.runQuery('SELECT COUNT(*) AS n_days FROM days WHERE online_min IS NULL');
  if (!result.ok)
    throw new Error(`could not count the days with no online minutes: ${result.message}`);
  const count = result.rows[0]?.n_days;
  return typeof count === 'number' ? count : 0;
}

const daysWord = (untimed: number): string =>
  `${String(untimed)} day${untimed === 1 ? ' has' : 's have'}`;

/** Why the query is sent back, or null when it may run: an aggregate of
 * the minutes over days or weeks, with untimed days in the store and no
 * filter that leaves them out. */
export function untimedRefusalOf(sql: string, untimed: number): string | null {
  if (untimed === 0) return null;
  const isHazard =
    RAW_TABLE_PATTERN.test(sql) &&
    MINUTES_AGGREGATE_PATTERN.test(sql) &&
    !TIMED_FILTER_PATTERN.test(sql);
  if (!isHazard) return null;
  return `${daysWord(untimed)} no online minutes (online_min NULL) and still ${untimed === 1 ? 'has' : 'have'} pay: an aggregate of online_min, active_min or dead_min over days or weeks would set their pay against minutes that never covered it. Read day_rates (it holds only days with online minutes), or add WHERE online_min IS NOT NULL`;
}

/** What a day_rates result is told: the days it leaves out. */
export function untimedNoteOf(sql: string, untimed: number): string | null {
  if (untimed === 0 || !DAY_RATES_PATTERN.test(sql)) return null;
  return `${daysWord(untimed)} no online minutes and ${untimed === 1 ? 'is' : 'are'} not in day_rates: a rate or a total from it rests on the days it counts. For pay or promotions in all, or a count of every worked day, read days.`;
}

/** The result with the day_rates note beside whatever note it has. */
export function withUntimedNote(
  sql: string,
  result: GuardedResult,
  untimed: number,
): GuardedResult {
  const note = untimedNoteOf(sql, untimed);
  if (note === null || !result.ok) return result;
  return { ...result, note: result.note === null ? note : `${result.note} ${note}` };
}
