import { withDatasetDb, type DataDirArg } from '../agent/chatCommand.js';
import type { QueryDb } from '../agent/queryDb.js';
import { renderWeeklySummary } from './render.js';
import { weekStartsOf } from './weekFacts.js';
import { weeklySummaryOf, type WeeklySummary } from './weeklySummary.js';

// weekly-summary: one week's numbers report from one data dir, keyless.
// The plain-English summary on top of it is weekly-brief (briefCommand.ts),
// which reads the same week the same way and falls back to this report.

export interface WeeklySummaryOptions {
  readonly dataDir: DataDirArg;
  /** The Monday the week starts on; null means the latest week stored. */
  readonly weekStart: string | null;
}

export interface WeeklySummaryResult {
  readonly report: string;
}

/** The summary of the week asked for, the latest stored when none is
 * named; an empty store is refused, naming the dir and what to do. */
export function summaryOfWeek(db: QueryDb, options: WeeklySummaryOptions): WeeklySummary {
  const weekStart = options.weekStart ?? weekStartsOf(db).at(-1);
  if (weekStart === undefined) {
    throw new Error(
      `no week in ${options.dataDir.label} to summarize: land one with ingest-web first`,
    );
  }
  return weeklySummaryOf(db, weekStart);
}

export function weeklySummaryCommand(options: WeeklySummaryOptions): Promise<WeeklySummaryResult> {
  return withDatasetDb([options.dataDir], (db) =>
    Promise.resolve({ report: renderWeeklySummary(summaryOfWeek(db, options)) }),
  );
}
