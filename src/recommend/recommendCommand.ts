import { withDatasetDb, type DataDirArg } from '../agent/chatCommand.js';
import { earningsDateOf } from '../web/normalize.js';
import { NoRecordError, recommendationOf } from './recommendation.js';
import { renderRecommendation } from './renderRecommendation.js';

// recommend: the pre-session recommendation for one day from one data dir,
// keyless (M7 PR 1). Code works out and prints every line; the same store
// and the same day give the same text.

const MS_PER_SECOND = 1000;

export interface RecommendOptions {
  readonly dataDir: DataDirArg;
  /** The day asked about, YYYY-MM-DD; null means today on his 4 AM day. */
  readonly forDate: string | null;
  /** The clock "today" is read from; the system's when not given. */
  readonly now?: () => Date;
}

export interface RecommendResult {
  readonly report: string;
}

/** Today as he counts days: the market's date, the day before until 4 AM. */
function todayOf(now: () => Date): string {
  return earningsDateOf(Math.floor(now().getTime() / MS_PER_SECOND));
}

export function recommendCommand(options: RecommendOptions): Promise<RecommendResult> {
  const forDate = options.forDate ?? todayOf(options.now ?? (() => new Date()));
  return withDatasetDb([options.dataDir], (db) => {
    try {
      return Promise.resolve({ report: renderRecommendation(recommendationOf(db, forDate)) });
    } catch (error: unknown) {
      if (!(error instanceof NoRecordError)) throw error;
      throw new Error(
        `no worked day in ${options.dataDir.label} to recommend from: land a week with ingest-web first`,
        { cause: error },
      );
    }
  });
}
