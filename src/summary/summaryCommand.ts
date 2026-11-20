import { withDatasetDb, type DataDirArg } from '../agent/chatCommand.js';
import { renderWeeklySummary } from './render.js';
import { weekStartsOf } from './weekFacts.js';
import { weeklySummaryOf } from './weeklySummary.js';

// weekly-summary: one week's summary from one data dir, keyless. The same
// text is printed under a passing ingest-web (his D5 of 2026-11-19: the
// summary shows up when a week lands, and can be reprinted for any week).

export interface WeeklySummaryOptions {
  readonly dataDir: DataDirArg;
  /** The Monday the week starts on; null means the latest week stored. */
  readonly weekStart: string | null;
}

export interface WeeklySummaryResult {
  readonly report: string;
}

export function weeklySummaryCommand(options: WeeklySummaryOptions): Promise<WeeklySummaryResult> {
  return withDatasetDb([options.dataDir], (db) => {
    const weekStart = options.weekStart ?? weekStartsOf(db).at(-1);
    if (weekStart === undefined) {
      throw new Error(
        `no week in ${options.dataDir.label} to summarize: land one with ingest-web first`,
      );
    }
    return Promise.resolve({ report: renderWeeklySummary(weeklySummaryOf(db, weekStart)) });
  });
}
