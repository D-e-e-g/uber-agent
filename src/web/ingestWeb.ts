import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { errorMessageOf } from '../errors.js';
import { formatCentsToDisplayDollars } from '../money.js';
import { assertOutsideGoldenDir } from '../paths.js';
import { reconcile, type ReconcileReport } from '../pipeline/reconcile.js';
import { describeZodIssues, type DaySummary } from '../schemas.js';
import { describeStoreTarget, loadDataStore, mergeDataset, saveDataStore } from '../store/csv.js';
import { loadMinutes, minutesByDate, type DayMinutes } from '../store/minutes.js';
import {
  CapturedFeedSchema,
  CapturedStatementSchema,
  FEED_FILE,
  STATEMENT_FILE,
  TRIPS_DIR,
} from './captureWeek.js';
import { normalizeWeek, type NormalizedWeek } from './normalize.js';
import {
  parseTripCard,
  type FeedActivity,
  type StatementSummary,
  type TripCard,
} from './schemas.js';
import {
  addMoney,
  earnedWeekStandingOf,
  lateMoneyFor,
  lateMoneyNotes,
  paidLateOf,
  type LateMoney,
  type PaidLate,
} from './lateMoney.js';
import {
  deriveWeek,
  extractStatementLines,
  parseStatementLines,
  type DerivedWeek,
  type StatementMoney,
} from './statement.js';

// ingest-web: the pure replay of one captured week into the store. Raw JSON
// -> normalized runs and other earnings -> the statement's money -> day rows
// (derived money, typed minutes) and the week row -> the SAME reconcile gate
// the screenshot path runs -> day-level merge into the CSVs. On this path the
// day checksums hold by construction (the days are derived from the rows);
// the independent check is the week's money against the statement, Uber's
// own figure. On a disagreement nothing is written. Tips short of the
// statement means the pull came before a tip settled: the week is pulled
// again (a saved trip card is not pulled again, so it is removed first).
// Tips over the statement means a tip paid late: a later week's statement
// has it (lateMoney.ts). Any other money off is a row the feed never served
// or whose money a rule left out (a Quest with no payout row); a re-pull
// does not settle it.

export interface IngestWebOptions {
  capturesDir: string;
  dataDir: string;
}

export interface IngestWebResult {
  ok: boolean;
  report: string;
  /** The Monday the replayed week starts on: the week in the store when ok. */
  weekStart: string;
}

// --- the captured files ---

async function readJsonFile(file: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error: unknown) {
    throw new Error(`cannot read ${file}: ${errorMessageOf(error)}`, { cause: error });
  }
  try {
    return JSON.parse(text);
  } catch (error: unknown) {
    throw new Error(`${file} is not JSON: ${errorMessageOf(error)}`, { cause: error });
  }
}

function parseFile<T>(file: string, schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw new Error(`${file} rejected: ${describeZodIssues(result.error)}`);
  }
  return result.data;
}

interface CapturedWeek {
  weekStart: string;
  weekEnd: string;
  activities: readonly FeedActivity[];
  cards: ReadonlyMap<string, TripCard>;
  summary: StatementSummary;
  statementPdfBase64: string;
}

async function readTripCards(tripsDir: string): Promise<ReadonlyMap<string, TripCard>> {
  let files: string[];
  try {
    files = (await readdir(tripsDir)).filter((name) => name.endsWith('.json')).sort();
  } catch (error: unknown) {
    throw new Error(`cannot list ${tripsDir}: ${errorMessageOf(error)}`, { cause: error });
  }
  const entries = await Promise.all(
    files.map(async (name): Promise<[string, TripCard]> => {
      const file = path.join(tripsDir, name);
      let card: TripCard;
      try {
        card = parseTripCard(await readJsonFile(file));
      } catch (error: unknown) {
        throw new Error(`${file}: ${errorMessageOf(error)}`, { cause: error });
      }
      return [path.basename(name, '.json'), card];
    }),
  );
  return new Map(entries);
}

async function readCapturedWeek(capturesDir: string): Promise<CapturedWeek> {
  const feedFile = path.join(capturesDir, FEED_FILE);
  const statementFile = path.join(capturesDir, STATEMENT_FILE);
  const feed = parseFile(feedFile, CapturedFeedSchema, await readJsonFile(feedFile));
  const statement = parseFile(
    statementFile,
    CapturedStatementSchema,
    await readJsonFile(statementFile),
  );
  const cards = await readTripCards(path.join(capturesDir, TRIPS_DIR));
  return {
    weekStart: feed.weekStart,
    weekEnd: feed.weekEnd,
    activities: feed.activities,
    cards,
    summary: statement.summary,
    statementPdfBase64: statement.statementPdfBase64,
  };
}

// --- the report ---

/** The cards the feed's TRIP/CT rows name; a stray file in trips/ (a row
 * the feed no longer lists after a re-pull) is reported, never counted. */
function cardsNamedByFeed(captured: CapturedWeek): number {
  return captured.activities.filter(
    (activity) =>
      (activity.type === 'TRIP' || activity.type === 'CT') && captured.cards.has(activity.uuid),
  ).length;
}

function strayCardNotes(captured: CapturedWeek): string[] {
  const named = new Set(captured.activities.map((activity) => activity.uuid));
  const stray = [...captured.cards.keys()].filter((uuid) => !named.has(uuid));
  return stray.length === 0
    ? []
    : [
        `${String(stray.length)} trip card file(s) in ${TRIPS_DIR}/ belong to no row of ${FEED_FILE} (left by an earlier pull) and were ignored`,
      ];
}

interface ReplayOutcome {
  capturesDir: string;
  captured: CapturedWeek;
  normalized: NormalizedWeek;
  days: readonly {
    date: string;
    dayOfWeek: string;
    totalCents: number;
    onlineMin: number | null;
  }[];
  week: { weekStart: string; weekEnd: string; totalCents: number };
  gate: ReconcileReport;
  storeLine: string | null;
  /** Days with no typed minutes that kept the store's. */
  keptMinutesDates: readonly string[];
  /** What the report says of late-paid money, taken in or paid here. */
  lateNotes: readonly string[];
}

const TIPS_CHECK = 'week_tips';
const STATEMENT_CHECKS = new Set([
  TIPS_CHECK,
  'week_total',
  'week_net_fare',
  'week_other_earnings',
]);
const TIPS_LAG_HINT =
  "  The statement has a tip the trips do not have - pull the week again after the tips settle. A trip card already saved is not pulled again: remove it from the week's trips folder first.";
const TIPS_AHEAD_HINT =
  "  The trips have a tip the statement does not have - if it was paid late, a later week's statement has it: capture that week, then land this one again.";
const OTHER_MONEY_HINT =
  '  The statement and the rows disagree on money that is not a tip - a re-pull will not settle it; the notes above, if any, name a row whose money was left out or a run whose trip card was used over its feed row.';

/** What to do about a failed statement check, null when none failed: a tip
 * the pull came before settles with a new pull, a tip the statement lacks
 * is paid on a later one, any other money settles with neither. */
function statementHintOf(gate: ReconcileReport): string | null {
  const tips = gate.failures.find((failure) => failure.check === TIPS_CHECK);
  if (tips !== undefined) return tips.actual < tips.expected ? TIPS_LAG_HINT : TIPS_AHEAD_HINT;
  const failed = gate.failures.map((failure) => failure.check);
  return failed.some((check) => STATEMENT_CHECKS.has(check)) ? OTHER_MONEY_HINT : null;
}

/** Said of the days he typed no minutes for. A day the store already
 * holds minutes for keeps them. Any other lands with its trips and pay,
 * and what is then unknown is named, with the way to fill it in later. */
function untypedMinutesNotes(outcome: ReplayOutcome): string[] {
  const kept = outcome.keptMinutesDates;
  const unknown = outcome.days.filter((day) => day.onlineMin === null).map((day) => day.date);
  const one = unknown.length === 1;
  const noRun = unknown.filter(
    (date) => !outcome.normalized.runs.some((run) => run.earningsDate === date),
  );
  return [
    ...(kept.length === 0
      ? []
      : [
          `No Online / Active minutes typed for ${kept.join(', ')}: the minutes the store already holds for ${kept.length === 1 ? 'it' : 'them'} were kept.`,
        ]),
    ...(unknown.length === 0 || !outcome.gate.ok
      ? []
      : [
          `No Online / Active minutes typed for ${unknown.join(', ')}: ${one ? 'that day lands' : 'those days land'} with ${one ? 'its' : 'their'} pay and any trips, and pay for each hour online is unknown for ${one ? 'it' : 'them'} and for the week. To fill them in, run set-day-minutes for each day, then ingest-web again.`,
        ]),
    ...(noRun.length === 0 || !outcome.gate.ok
      ? []
      : [
          `${noRun.join(', ')}: no run that day, only other earnings. If you were not online then, set-day-minutes <date> 0 0 says so.`,
        ]),
  ];
}

/** The minutes each day of the replay reads: the typed ones first; for a
 * day with none typed, the minutes the store already holds for it (a week
 * that first came in through screenshots, or was typed and landed before).
 * Landing without minutes must never turn known minutes into unknown. */
function minutesForReplay(
  typed: ReadonlyMap<string, DayMinutes>,
  stored: readonly DaySummary[],
): { minutes: ReadonlyMap<string, DayMinutes>; storedDates: ReadonlySet<string> } {
  const fromStore = stored.flatMap((day): [string, DayMinutes][] =>
    typed.has(day.date) || day.onlineMin === null || day.activeMin === null
      ? []
      : [[day.date, { onlineMin: day.onlineMin, activeMin: day.activeMin }]],
  );
  return {
    minutes: new Map([...typed, ...fromStore]),
    storedDates: new Set(fromStore.map(([date]) => date)),
  };
}

function formatReport(outcome: ReplayOutcome): string {
  const { captured, normalized, days, week, gate } = outcome;
  const lines = [
    `Replayed ${outcome.capturesDir}: ${String(captured.activities.length)} activities, ${String(cardsNamedByFeed(captured))} trip cards, statement ${captured.summary.formattedStartAt} - ${captured.summary.formattedEndAt}.`,
    gate.ok ? 'Days landed:' : 'Days derived (not written):',
    ...days.map((day) => {
      const runCount = normalized.runs.filter((run) => run.earningsDate === day.date).length;
      return `  ${day.date} (${day.dayOfWeek}) - ${String(runCount)} run(s), day total $${formatCentsToDisplayDollars(day.totalCents)}`;
    }),
    `Week ${week.weekStart} to ${week.weekEnd}: $${formatCentsToDisplayDollars(week.totalCents)}.`,
  ];
  const notes = [
    ...normalized.notes,
    ...strayCardNotes(captured),
    ...outcome.lateNotes,
    ...untypedMinutesNotes(outcome),
  ];
  if (notes.length > 0) {
    lines.push('Notes:', ...notes.map((note) => `  ${note}`));
  }
  if (gate.ok) {
    if (outcome.storeLine !== null) lines.push(outcome.storeLine);
    lines.push('All reconciliation checksums passed. CSVs updated.');
  } else {
    lines.push(
      'RECONCILE GATE FAILED - nothing was written:',
      ...gate.failures.map((failure) => `  ${failure.message}`),
    );
    const hint = statementHintOf(gate);
    if (hint !== null) lines.push(hint);
  }
  return lines.join('\n');
}

// --- the replay ---

interface StatementRead {
  /** The week's own money. */
  week: StatementMoney;
  /** What the statement also pays for earlier weeks; null when nothing. */
  paidForEarlierWeeks: PaidLate | null;
}

async function statementOf(captured: CapturedWeek): Promise<StatementRead> {
  const lines = await extractStatementLines(captured.statementPdfBase64);
  return {
    week: parseStatementLines(lines),
    paidForEarlierWeeks: paidLateOf(lines, captured.weekStart),
  };
}

interface DeriveInput {
  capturesDir: string;
  captured: CapturedWeek;
  normalized: NormalizedWeek;
  statement: StatementMoney;
  minutes: ReadonlyMap<string, DayMinutes>;
}

/** The week's days and week row, with the late money in when later
 * statements pay for this week's trips: late-paid money counts in the week
 * earned. */
async function deriveWithLateMoney(
  input: DeriveInput,
): Promise<DerivedWeek & { late: LateMoney | null }> {
  const { capturesDir, captured, normalized, statement, minutes } = input;
  const weekOf = (money: StatementMoney): DerivedWeek =>
    deriveWeek({
      weekStart: captured.weekStart,
      weekEnd: captured.weekEnd,
      runs: normalized.runs,
      otherEarnings: normalized.otherEarnings,
      statement: money,
      dayMinutes: minutes,
    });
  const own = weekOf(statement);
  const late = await lateMoneyFor(capturesDir, captured.weekStart, own.days, statement);
  return { ...(late === null ? own : weekOf(addMoney(statement, late.money))), late };
}

/** Replay a captured week through normalize -> statement -> deriveWeek ->
 * reconcile -> store. The store is read for the minutes it already holds
 * and written only after a passing gate; a failing gate returns the report
 * without touching the data dir. */
export async function ingestWeb(options: IngestWebOptions): Promise<IngestWebResult> {
  const dataRoot = path.resolve(options.dataDir);
  assertOutsideGoldenDir(dataRoot, 'ingest');
  const capturesDir = path.resolve(options.capturesDir);
  const captured = await readCapturedWeek(capturesDir);
  const normalized = normalizeWeek({ activities: captured.activities, cards: captured.cards });
  const statement = await statementOf(captured);
  const existing = await loadDataStore(dataRoot);
  const { minutes, storedDates } = minutesForReplay(
    minutesByDate(await loadMinutes(dataRoot)),
    existing.days,
  );
  const { days, week, late } = await deriveWithLateMoney({
    capturesDir,
    captured,
    normalized,
    statement: statement.week,
    minutes,
  });
  const gate = reconcile(normalized.runs, days, week);
  const paid = statement.paidForEarlierWeeks;
  const standing =
    paid === null ? null : await earnedWeekStandingOf(capturesDir, paid, existing.weeks);
  const outcomeBase = {
    capturesDir,
    captured,
    normalized,
    days,
    week,
    gate,
    keptMinutesDates: days.map((day) => day.date).filter((date) => storedDates.has(date)),
    lateNotes: lateMoneyNotes(late, paid, standing),
  };
  if (!gate.ok) {
    return {
      ok: false,
      report: formatReport({ ...outcomeBase, storeLine: null }),
      weekStart: week.weekStart,
    };
  }
  await saveDataStore(dataRoot, mergeDataset(existing, { runs: normalized.runs, days, week }));
  return {
    ok: true,
    report: formatReport({ ...outcomeBase, storeLine: describeStoreTarget(dataRoot, existing) }),
    weekStart: week.weekStart,
  };
}
