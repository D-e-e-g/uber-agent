import {
  DaySummarySchema,
  RunSchema,
  WeekSummarySchema,
  type DaySummary,
  type Run,
  type ScreenshotExtraction,
  type TripListRow,
  type WeekSummary,
} from '../schemas.js';

// Precondition: inputs are zod-parsed ScreenshotExtraction objects (schemas.ts).
// Assembly trusts their shape and only decides identity, dating, and ordering;
// whether the assembled numbers are TRUE is reconcile.ts's job, not ours.

/** Raised when a batch is structurally untrustworthy: conflicting captures,
 * undatable labels, or no weekly summary to date the batch against. */
export class AssemblyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AssemblyError';
  }
}

export interface AssemblyWarning {
  kind: 'suspected_scroll_gap';
  date: string;
  message: string;
}

/** An "Other earnings" line item (e.g. Earnings Guarantee), dated to its day.
 * Not a run: it has no trip behind it and lands on the day summary's ledger. */
export interface AssembledOtherEarning {
  date: string;
  timeLabel: string;
  label: string;
  amountCents: number;
}

export interface AssembledDataset {
  runs: readonly Run[];
  days: readonly DaySummary[];
  week: WeekSummary;
  otherEarnings: readonly AssembledOtherEarning[];
  warnings: readonly AssemblyWarning[];
}

const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;
// Indexed by Date#getUTCDay() (0 = Sunday).
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

const DAY_LABEL_PATTERN =
  /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{1,2})$/;

// Post-midnight spillover: rows up to 5:01 AM were observed still counting for
// the prior evening's earnings day, and no golden shift starts before 6 AM.
// Clock times earlier than this cutoff therefore sort AFTER the evening rows.
const SPILLOVER_CUTOFF_MIN = 6 * 60;
const MINUTES_PER_DAY = 24 * 60;
const SECONDS_PER_MINUTE = 60;

type TripListExtraction = Extract<ScreenshotExtraction, { screenType: 'trip_list' }>;
type DailyExtraction = Extract<ScreenshotExtraction, { screenType: 'daily_summary' }>;
type WeeklyExtraction = Extract<ScreenshotExtraction, { screenType: 'weekly_summary' }>;

/** JSON with object keys sorted, so equal records stringify identically. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, node: unknown) =>
    node !== null && typeof node === 'object' && !Array.isArray(node)
      ? Object.fromEntries(
          Object.entries(node as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : node,
  );
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** Weekday of an ISO date, computed in UTC so the host timezone never matters. */
function weekdayOf(isoDate: string): string {
  const dayIndex = new Date(`${isoDate}T00:00:00Z`).getUTCDay();
  return WEEKDAYS[dayIndex] ?? 'invalid-date';
}

function clockTimeToMinutes(timeLabel: string): number {
  const [clock = '', meridiem = ''] = timeLabel.split(' ');
  const [hourText = '0', minuteText = '0'] = clock.split(':');
  const hour = Number(hourText) % 12;
  return (meridiem === 'PM' ? hour + 12 : hour) * 60 + Number(minuteText);
}

/** Sort key within one earnings day: spillover clock times follow the evening. */
function daySortMinutes(timeLabel: string): number {
  const minutes = clockTimeToMinutes(timeLabel);
  return minutes < SPILLOVER_CUTOFF_MIN ? minutes + MINUTES_PER_DAY : minutes;
}

/**
 * Resolve "Wed, Jun 3" to an ISO date. The year comes from the weekly summary
 * (driver decision 2026-07-14): a label's month must be the week's start or end
 * month, and the label's weekday must match the resolved date — anything else
 * is a misread extraction, refused rather than guessed at.
 */
function resolveDayLabel(dayLabel: string, week: WeekSummary): string {
  const match = DAY_LABEL_PATTERN.exec(dayLabel);
  if (!match) {
    throw new AssemblyError(`unparseable day label "${dayLabel}" — expected e.g. "Wed, Jun 3"`);
  }
  const [, labelWeekday = '', monthName = '', dayText = '0'] = match;
  const month = MONTHS.indexOf(monthName as (typeof MONTHS)[number]) + 1;

  const startYear = Number(week.weekStart.slice(0, 4));
  const startMonth = Number(week.weekStart.slice(5, 7));
  const endYear = Number(week.weekEnd.slice(0, 4));
  const endMonth = Number(week.weekEnd.slice(5, 7));

  let year: number;
  if (month === startMonth) {
    year = startYear;
  } else if (month === endMonth) {
    year = endYear;
  } else {
    throw new AssemblyError(
      `day label "${dayLabel}" names a month outside the week ${week.weekStart} to ${week.weekEnd}`,
    );
  }

  const dayOfMonth = Number(dayText);
  const isoDate = `${String(year)}-${pad2(month)}-${pad2(dayOfMonth)}`;

  // JS Date rolls impossible days over (Jun 31 → Jul 1) instead of failing,
  // which could hand the weekday check a "matching" rolled-over date — so the
  // constructed date must round-trip to the same month and day.
  const parsed = new Date(`${isoDate}T00:00:00Z`);
  if (
    Number.isNaN(parsed.getTime()) ||
    parsed.getUTCMonth() + 1 !== month ||
    parsed.getUTCDate() !== dayOfMonth
  ) {
    throw new AssemblyError(`day label "${dayLabel}" is not a real calendar date`);
  }

  const actualWeekday = weekdayOf(isoDate);
  if (actualWeekday !== labelWeekday) {
    throw new AssemblyError(
      `day label "${dayLabel}" resolves to ${isoDate}, which is a ${actualWeekday} — weekday mismatch, check the extraction`,
    );
  }

  if (isoDate < week.weekStart || isoDate > week.weekEnd) {
    throw new AssemblyError(
      `day label "${dayLabel}" resolves to ${isoDate}, outside the week ${week.weekStart} to ${week.weekEnd}`,
    );
  }
  return isoDate;
}

function selectWeek(extractions: readonly ScreenshotExtraction[]): WeekSummary {
  const weeklies = extractions.filter(
    (extraction): extraction is WeeklyExtraction => extraction.screenType === 'weekly_summary',
  );
  const [first, ...rest] = weeklies;
  if (first === undefined) {
    throw new AssemblyError(
      'batch has no weekly summary — day labels cannot be dated and the week cannot be built',
    );
  }
  const week = WeekSummarySchema.parse(first);
  for (const other of rest) {
    if (canonical(WeekSummarySchema.parse(other)) !== canonical(week)) {
      throw new AssemblyError(
        `conflicting weekly summaries for ${week.weekStart} to ${week.weekEnd} — re-shoot the weekly screen`,
      );
    }
  }
  return week;
}

function selectDailies(extractions: readonly ScreenshotExtraction[]): DailyExtraction[] {
  const byDate = new Map<string, DailyExtraction>();
  for (const extraction of extractions) {
    if (extraction.screenType !== 'daily_summary') continue;
    const seen = byDate.get(extraction.date);
    if (seen === undefined) {
      byDate.set(extraction.date, extraction);
    } else if (canonical(seen) !== canonical(extraction)) {
      throw new AssemblyError(
        `conflicting daily summaries for ${extraction.date} — re-shoot the daily screen`,
      );
    }
  }
  return [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
}

interface CollectedRow {
  row: TripListRow;
  date: string;
  /** Indices of the capture windows (trip_list extractions) that showed this row. */
  windows: Set<number>;
}

function rowIdentity(row: TripListRow): string {
  return row.rowKind === 'run'
    ? ['run', row.dayLabel, row.timeLabel, row.merchant, String(row.totalCents)].join('|')
    : ['other', row.dayLabel, row.timeLabel, row.label, String(row.amountCents)].join('|');
}

function rowName(row: TripListRow): string {
  return row.rowKind === 'run' ? row.merchant : row.label;
}

function rowDescription(row: TripListRow): string {
  return `"${row.dayLabel} ${row.timeLabel} ${rowName(row)}"`;
}

/** Merge every trip-list row across windows: identical duplicates collapse,
 * same-identity disagreements are refused — never guess which capture is right. */
function collectRows(tripLists: readonly TripListExtraction[], week: WeekSummary): CollectedRow[] {
  const byIdentity = new Map<string, CollectedRow>();
  tripLists.forEach((tripList, windowIndex) => {
    for (const row of tripList.rows) {
      const identity = rowIdentity(row);
      const seen = byIdentity.get(identity);
      if (seen === undefined) {
        byIdentity.set(identity, {
          row,
          date: resolveDayLabel(row.dayLabel, week),
          windows: new Set([windowIndex]),
        });
      } else if (canonical(seen.row) !== canonical(row)) {
        throw new AssemblyError(
          `two captures disagree about the row ${rowDescription(row)} — re-shoot that stretch`,
        );
      } else {
        seen.windows.add(windowIndex);
      }
    }
  });
  return [...byIdentity.values()];
}

/** The last row of each island and the first row of the next, in day order —
 * the exact stretches no capture window vouches for.
 * Precondition: islandOf must be the post-union find — every window of a day
 * already glued to its final root — or rows would be grouped mid-merge. */
function describeGapBoundaries(
  dayRows: readonly CollectedRow[],
  islandOf: (windowIndex: number) => number,
): string {
  const islands = new Map<number, CollectedRow[]>();
  for (const entry of dayRows) {
    const [head] = [...entry.windows];
    if (head === undefined) continue;
    const root = islandOf(head);
    const members = islands.get(root);
    if (members === undefined) islands.set(root, [entry]);
    else members.push(entry);
  }

  const coverages = [...islands.values()]
    .flatMap((members) => {
      const ordered = [...members].sort(
        (a, b) => daySortMinutes(a.row.timeLabel) - daySortMinutes(b.row.timeLabel),
      );
      const first = ordered[0];
      const last = ordered[ordered.length - 1];
      return first === undefined || last === undefined ? [] : [{ first, last }];
    })
    .sort(
      (a, b) => daySortMinutes(a.first.row.timeLabel) - daySortMinutes(b.first.row.timeLabel),
    );

  return coverages
    .slice(0, -1)
    .flatMap((island, index) => {
      const next = coverages[index + 1];
      if (next === undefined) return [];
      return [
        `between ${island.last.row.timeLabel} (${rowName(island.last.row)}) and ` +
          `${next.first.row.timeLabel} (${rowName(next.first.row)})`,
      ];
    })
    .join(', or ');
}

/**
 * A day whose capture windows never overlap on a shared row may hide a scroll
 * gap between them: connected windows vouch for continuous coverage, disjoint
 * groups do not. Overlap through ANY shared row of that day counts.
 */
function detectScrollGaps(rows: readonly CollectedRow[]): AssemblyWarning[] {
  const dates = [...new Set(rows.map((entry) => entry.date))].sort();
  return dates.flatMap((date) => {
    const dayRows = rows.filter((entry) => entry.date === date);
    const parent = new Map<number, number>();
    const find = (node: number): number => {
      const above = parent.get(node) ?? node;
      if (above === node) return node;
      const root = find(above);
      parent.set(node, root);
      return root;
    };
    for (const entry of dayRows) {
      const [head, ...others] = [...entry.windows];
      if (head === undefined) continue;
      for (const window of others) {
        parent.set(find(window), find(head));
      }
    }
    const windows = new Set(dayRows.flatMap((entry) => [...entry.windows]));
    const components = new Set([...windows].map(find));
    if (components.size <= 1) return [];
    return [
      {
        kind: 'suspected_scroll_gap' as const,
        date,
        message: `${date}: ${String(components.size)} groups of capture windows cover this day without overlapping rows — no coverage ${describeGapBoundaries(dayRows, find)}; re-shoot a bridging window`,
      },
    ];
  });
}

function toRun(entry: CollectedRow): Run | null {
  if (entry.row.rowKind !== 'run') return null;
  const { timeLabel, durationSec, merchant, type, miles, totalCents, tipCents, status } = entry.row;
  return RunSchema.parse({
    earningsDate: entry.date,
    startTime: timeLabel,
    durationMin: Math.round(durationSec / SECONDS_PER_MINUTE),
    // The trip list shows no toll figure; toll is informational-only (never in
    // any checksum) and stays 0 until a real source for it exists.
    tollCents: 0,
    merchant,
    type,
    miles,
    totalCents,
    tipCents,
    status,
    dropoffArea: entry.row.dropoffArea,
  });
}

function toOtherEarning(entry: CollectedRow): AssembledOtherEarning | null {
  if (entry.row.rowKind !== 'other_earnings') return null;
  return {
    date: entry.date,
    timeLabel: entry.row.timeLabel,
    label: entry.row.label,
    amountCents: entry.row.amountCents,
  };
}

function byDateThenTime(a: { date: string; time: string }, b: { date: string; time: string }) {
  if (a.date !== b.date) return a.date < b.date ? -1 : 1;
  return daySortMinutes(a.time) - daySortMinutes(b.time);
}

function toDaySummary(daily: DailyExtraction, completedRuns: number): DaySummary {
  return DaySummarySchema.parse({
    date: daily.date,
    dayOfWeek: weekdayOf(daily.date),
    onlineMin: daily.onlineMin,
    activeMin: daily.activeMin,
    uberTripCount: daily.uberTripCount,
    completedRuns,
    netFareCents: daily.netFareCents,
    otherEarningsCents: daily.otherEarningsCents,
    tipCents: daily.tipCents,
    totalCents: daily.totalCents,
  });
}

/**
 * Turn one capture batch (many overlapping screenshots) into the single clean
 * dataset the reconcile gate verifies: rows deduped across windows, dated by
 * Uber's own earnings-day labels (never the clock date), sorted spillover-aware,
 * with suspected scroll gaps surfaced as warnings — data, not exceptions.
 */
export function assemble(extractions: readonly ScreenshotExtraction[]): AssembledDataset {
  const week = selectWeek(extractions);
  const tripLists = extractions.filter(
    (extraction): extraction is TripListExtraction => extraction.screenType === 'trip_list',
  );

  const collected = collectRows(tripLists, week);
  const warnings = detectScrollGaps(collected);

  const runs = collected
    .map(toRun)
    .filter((run): run is Run => run !== null)
    .sort((a, b) =>
      byDateThenTime(
        { date: a.earningsDate, time: a.startTime },
        { date: b.earningsDate, time: b.startTime },
      ),
    );

  const otherEarnings = collected
    .map(toOtherEarning)
    .filter((item): item is AssembledOtherEarning => item !== null)
    .sort((a, b) =>
      byDateThenTime({ date: a.date, time: a.timeLabel }, { date: b.date, time: b.timeLabel }),
    );

  const days = selectDailies(extractions).map((daily) =>
    toDaySummary(
      daily,
      runs.filter((run) => run.earningsDate === daily.date && run.status === 'completed').length,
    ),
  );

  return { runs, days, week, otherEarnings, warnings };
}
