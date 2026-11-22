import { withDatasetDb } from '../agent/chatCommand.js';
import { boundedModelText } from '../agent/protocol.js';
import { errorMessageOf } from '../errors.js';
import type { LlmAdapter } from '../llm/adapter.js';
import { factSheetOf } from './factSheet.js';
import { renderWeeklySummary } from './render.js';
import { renderBrief } from './renderBrief.js';
import { summaryOfWeek, type WeeklySummaryOptions } from './summaryCommand.js';
import { writeBrief, type WriteOutcome } from './writeBrief.js';

// weekly-brief: one week's plain-English summary (M6 PR 2). The same text
// prints under a passing ingest-web (his S1: only the plain summary prints
// when a week lands; the numbers report stays its own command).
//
// His K1: with no key, or when the model step fails, the numbers report
// prints with one line saying why. No answer the model wrote reaches the
// screen unless it passed every check. A week the store does not hold is
// still refused: there is no report to fall back to. A failure that is not
// the provider's (a bug) is thrown, never dressed as a fallback.

const MAX_REASON_CHARACTERS = 240;

export interface WeeklyBriefOptions extends WeeklySummaryOptions {
  /** Makes the model adapter, asked for only once the week is found; throws
   * with the reason when it cannot (no key for the configured model). */
  readonly adapterOf: () => LlmAdapter;
}

export interface WeeklyBriefResult {
  readonly report: string;
  readonly weekStart: string;
  /** What the writing loop returned; null when no model was asked. */
  readonly outcome: WriteOutcome | null;
}

type AdapterOrReason =
  | { readonly ok: true; readonly adapter: LlmAdapter }
  | { readonly ok: false; readonly reason: string };

function adapterOrReason(adapterOf: () => LlmAdapter): AdapterOrReason {
  try {
    return { ok: true, adapter: adapterOf() };
  } catch (error: unknown) {
    return { ok: false, reason: errorMessageOf(error) };
  }
}

/** The reason is one line of bounded text, control characters dropped,
 * wherever it came from (the adapter factory, the writing loop). */
function fallbackOf(reason: string, numbersReport: string): string {
  const why = boundedModelText(reason, MAX_REASON_CHARACTERS);
  return `No plain summary this time: ${why}. The numbers report is below.\n\n${numbersReport}`;
}

export function weeklyBriefCommand(options: WeeklyBriefOptions): Promise<WeeklyBriefResult> {
  return withDatasetDb([options.dataDir], async (db) => {
    const summary = summaryOfWeek(db, options);
    const { weekStart } = summary.numbers;
    const made = adapterOrReason(options.adapterOf);
    if (!made.ok) {
      return {
        report: fallbackOf(made.reason, renderWeeklySummary(summary)),
        weekStart,
        outcome: null,
      };
    }
    const sheet = factSheetOf(summary);
    const outcome = await writeBrief({ adapter: made.adapter, sheet });
    const report =
      outcome.kind === 'written'
        ? renderBrief(outcome.brief, sheet)
        : fallbackOf(outcome.reason, renderWeeklySummary(summary));
    return { report, weekStart, outcome };
  });
}
