import { formatCentsToDisplayDollars } from '../money.js';
import { isOutsideWeek, type DaySummary, type Run, type WeekSummary } from '../schemas.js';

// Precondition: inputs are zod-parsed (schemas.ts). The schema invariants
// (tip ≤ total per run, non-negative cents everywhere) guarantee every
// figure this module formats is a non-negative integer, which
// formatCentsToDisplayDollars requires. Hand-built objects that bypass the
// schemas void that guarantee.

/** Unit a reconciliation check is measured in. */
export type ReconcileUnit = 'cents' | 'minutes' | 'count';

/** Stable ids for every checksum the gate runs. */
export type ReconcileCheckId =
  | 'day_total'
  | 'day_tips'
  | 'day_net_fare'
  | 'trip_count_delta'
  | 'unmatched_day'
  | 'day_outside_week'
  | 'week_net_fare'
  | 'week_other_earnings'
  | 'week_tips'
  | 'week_total'
  | 'week_trip_count'
  | 'week_online_min'
  | 'week_active_min';

/** One failed checksum: where it failed, which check, and the exact numbers. */
export interface ReconcileFailure {
  /** Earnings day (YYYY-MM-DD) or "week <start> to <end>". */
  scope: string;
  check: ReconcileCheckId;
  /** The authoritative figure - Uber's own summary. */
  expected: number;
  /** The figure recomputed from the captured rows (or day summaries, for week checks). */
  actual: number;
  unit: ReconcileUnit;
  message: string;
}

/** Outcome of the full gate; nothing may be written to the CSVs unless `ok`. */
export interface ReconcileReport {
  ok: boolean;
  failures: readonly ReconcileFailure[];
}

function sumBy<T>(items: readonly T[], pick: (item: T) => number): number {
  return items.reduce((total, item) => total + pick(item), 0);
}

function centsLabel(cents: number): string {
  return `$${formatCentsToDisplayDollars(cents)} (${String(cents)} cents)`;
}

function moneyFailure(
  scope: string,
  check: ReconcileCheckId,
  label: string,
  expectedCents: number,
  actualCents: number,
): ReconcileFailure {
  return {
    scope,
    check,
    expected: expectedCents,
    actual: actualCents,
    unit: 'cents',
    message: `${scope}: ${label} - expected ${centsLabel(expectedCents)}, got ${centsLabel(actualCents)}`,
  };
}

/** A run as the day checks read it. A website run may carry other earnings
 * of its own (an adjustment printed on its trip card): inside its total,
 * filed under the day's other earnings and not under its fare. A run read
 * from the app's list has none. */
export type ReconciledRun = Run & { readonly otherEarningsCents?: number };

/**
 * The four day-level checksums of the golden-week reconciliation method:
 * extracted runs are trusted only when they sum to Uber's own daily summary.
 * Money is compared in integer cents with zero tolerance.
 */
export function reconcileDay(runs: readonly ReconciledRun[], day: DaySummary): ReconcileFailure[] {
  const runTotalCents = sumBy(runs, (run) => run.totalCents);
  const runTipCents = sumBy(runs, (run) => run.tipCents);
  const runOtherCents = sumBy(runs, (run) => run.otherEarningsCents ?? 0);
  const completedRunCount = runs.filter((run) => run.status === 'completed').length;

  return [
    ...dayMoneyFailures(day, { runTotalCents, runTipCents, runOtherCents }),
    ...tripCountFailures(day, completedRunCount),
  ];
}

interface RunSums {
  runTotalCents: number;
  runTipCents: number;
  runOtherCents: number;
}

/** The day's three money checksums against its runs, to the cent. */
function dayMoneyFailures(day: DaySummary, sums: RunSums): ReconcileFailure[] {
  const { runTotalCents, runTipCents, runOtherCents } = sums;
  const failures: ReconcileFailure[] = [];

  // A run's own other earnings are inside its total and inside the day's
  // other earnings: counted once.
  const totalFromRuns = runTotalCents + day.otherEarningsCents - runOtherCents;
  if (totalFromRuns !== day.totalCents) {
    failures.push(
      moneyFailure(
        day.date,
        'day_total',
        'run totals + other earnings vs day total',
        day.totalCents,
        totalFromRuns,
      ),
    );
  }

  if (runTipCents !== day.tipCents) {
    failures.push(
      moneyFailure(day.date, 'day_tips', 'run tips vs day tip', day.tipCents, runTipCents),
    );
  }

  const netFareFromRuns = runTotalCents - runTipCents - runOtherCents;
  if (netFareFromRuns !== day.netFareCents) {
    failures.push(
      moneyFailure(
        day.date,
        'day_net_fare',
        'run totals minus tips vs day net fare',
        day.netFareCents,
        netFareFromRuns,
      ),
    );
  }

  return failures;
}

/** uber_trip_count − completed runs = bundled add-on trips, which is always
 * ≥ 0; a negative delta means a run is misbinned or a counter was misread. */
function tripCountFailures(day: DaySummary, completedRunCount: number): ReconcileFailure[] {
  if (day.uberTripCount >= completedRunCount) return [];
  return [
    {
      scope: day.date,
      check: 'trip_count_delta',
      expected: completedRunCount,
      actual: day.uberTripCount,
      unit: 'count',
      message: `${day.date}: Uber trip count (${String(day.uberTripCount)}) is below the ${String(completedRunCount)} completed runs - extraction or day-binning is wrong`,
    },
  ];
}

type SummaryFields = Pick<
  DaySummary,
  | 'netFareCents'
  | 'otherEarningsCents'
  | 'tipCents'
  | 'totalCents'
  | 'onlineMin'
  | 'activeMin'
  | 'uberTripCount'
>;

interface WeekFieldCheck {
  check: ReconcileCheckId;
  label: string;
  pick: (summary: SummaryFields) => number;
}

interface WeekMinuteCheck {
  check: ReconcileCheckId;
  label: string;
  /** Null when the minutes were never captured. */
  pick: (summary: SummaryFields) => number | null;
}

const WEEK_MONEY_CHECKS: readonly WeekFieldCheck[] = [
  { check: 'week_net_fare', label: 'net fare', pick: (summary) => summary.netFareCents },
  {
    check: 'week_other_earnings',
    label: 'other earnings',
    pick: (summary) => summary.otherEarningsCents,
  },
  { check: 'week_tips', label: 'tips', pick: (summary) => summary.tipCents },
  { check: 'week_total', label: 'total', pick: (summary) => summary.totalCents },
];

const WEEK_MINUTE_CHECKS: readonly WeekMinuteCheck[] = [
  { check: 'week_online_min', label: 'online minutes', pick: (summary) => summary.onlineMin },
  { check: 'week_active_min', label: 'active minutes', pick: (summary) => summary.activeMin },
];

/** A minutes pick with unknown read as nothing to add. */
const known =
  (pick: WeekMinuteCheck['pick']) =>
  (summary: SummaryFields): number =>
    pick(summary) ?? 0;

/** The week and its days disagree on whether the minutes are known. */
function minutesKnownFailure(
  scope: string,
  check: ReconcileCheckId,
  label: string,
  weekMin: number | null,
  daysWithout: readonly string[],
  daysSum: number,
): ReconcileFailure {
  const message =
    weekMin === null
      ? `${scope}: every day has ${label} but the week states none`
      : `${scope}: the week states ${label} but ${daysWithout.join(', ')} ${daysWithout.length === 1 ? 'has' : 'have'} none`;
  return { scope, check, expected: weekMin ?? 0, actual: daysSum, unit: 'minutes', message };
}

/** The week's minutes against its days': known on both sides or on
 * neither, and within the rounding drift when known. */
function weekMinuteFailures(
  days: readonly DaySummary[],
  week: WeekSummary,
  scope: string,
): ReconcileFailure[] {
  const failures: ReconcileFailure[] = [];
  for (const { check, label, pick } of WEEK_MINUTE_CHECKS) {
    const expectedMin = pick(week);
    const without = days.filter((day) => pick(day) === null).map((day) => day.date);
    if (expectedMin === null && without.length > 0) continue;
    if (expectedMin === null || without.length > 0) {
      failures.push(
        minutesKnownFailure(scope, check, label, expectedMin, without, sumBy(days, known(pick))),
      );
      continue;
    }
    const actualMin = sumBy(days, known(pick));
    // ±(dayCount/2) in pure integers: |expected − actual| × 2 ≤ dayCount.
    if (Math.abs(expectedMin - actualMin) * 2 > days.length) {
      failures.push({
        scope,
        check,
        expected: expectedMin,
        actual: actualMin,
        unit: 'minutes',
        message: `${scope}: Σ(day ${label}) is ${String(actualMin)}, the weekly summary says ${String(expectedMin)} (allowed drift ±${String(days.length / 2)} min)`,
      });
    }
  }

  return failures;
}

/**
 * Week = Σ(days). Money and trip count must match exactly; each day's screen
 * rounds minutes to the whole minute, so minute fields tolerate a drift of up
 * to half a minute per captured day: |week − Σ(days)| ≤ dayCount / 2. A week's
 * minutes are known exactly when every day's are: unknown on both sides is
 * nothing to check, and one side alone is a failure (a week stating minutes
 * over a day with none would be a short sum).
 */
export function reconcileWeek(days: readonly DaySummary[], week: WeekSummary): ReconcileFailure[] {
  const scope = `week ${week.weekStart} to ${week.weekEnd}`;
  const failures: ReconcileFailure[] = [];

  for (const { check, label, pick } of WEEK_MONEY_CHECKS) {
    const expectedCents = pick(week);
    const actualCents = sumBy(days, pick);
    if (actualCents !== expectedCents) {
      failures.push(
        moneyFailure(scope, check, `Σ(day ${label}) vs week ${label}`, expectedCents, actualCents),
      );
    }
  }

  const tripCountFromDays = sumBy(days, (day) => day.uberTripCount);
  if (tripCountFromDays !== week.uberTripCount) {
    failures.push({
      scope,
      check: 'week_trip_count',
      expected: week.uberTripCount,
      actual: tripCountFromDays,
      unit: 'count',
      message: `${scope}: Σ(day trip counts) is ${String(tripCountFromDays)}, the weekly summary says ${String(week.uberTripCount)}`,
    });
  }

  return [...failures, ...weekMinuteFailures(days, week, scope)];
}

// An all-zero stray day moves no money checksum and widens the minute-drift
// allowance (±days/2), so without this check it sails through the gate.
function dayOutsideWeekFailure(date: string, week: WeekSummary): ReconcileFailure {
  return {
    scope: date,
    check: 'day_outside_week',
    expected: 0,
    actual: 1,
    unit: 'count',
    message: `${date}: day summary is dated outside the week ${week.weekStart} to ${week.weekEnd} - a stray capture from another week, remove it or re-shoot the batch`,
  };
}

function unmatchedDayFailure(date: string, runCount: number): ReconcileFailure {
  return {
    scope: date,
    check: 'unmatched_day',
    expected: 0,
    actual: runCount,
    unit: 'count',
    message: `${date}: ${String(runCount)} run(s) carry this earnings date but no day summary was captured - capture the daily summary or fix the binning`,
  };
}

/**
 * The full gate: every run must land on a captured day summary, every day must
 * sum to the penny, and the week must equal its days. A report with `ok: false`
 * means nothing gets written.
 */
export function reconcile(
  runs: readonly ReconciledRun[],
  days: readonly DaySummary[],
  week: WeekSummary,
): ReconcileReport {
  const knownDates = new Set(days.map((day) => day.date));
  const unmatchedDates = [...new Set(runs.map((run) => run.earningsDate))]
    .filter((date) => !knownDates.has(date))
    .sort();

  const outOfWeekDates = days
    .filter((day) => isOutsideWeek(day.date, week))
    .map((day) => day.date)
    .sort();

  const failures = [
    ...outOfWeekDates.map((date) => dayOutsideWeekFailure(date, week)),
    ...unmatchedDates.map((date) =>
      unmatchedDayFailure(date, runs.filter((run) => run.earningsDate === date).length),
    ),
    ...days.flatMap((day) =>
      reconcileDay(
        runs.filter((run) => run.earningsDate === day.date),
        day,
      ),
    ),
    ...reconcileWeek(days, week),
  ];

  return { ok: failures.length === 0, failures };
}
