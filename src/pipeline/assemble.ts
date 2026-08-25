import { ZodError } from 'zod';
import {
  DaySummarySchema,
  isOutsideWeek,
  isRealCalendarDate,
  RunSchema,
  WeekSummarySchema,
  type DaySummary,
  type OtherEarningsRow,
  type Run,
  type RunRow,
  type ScreenshotExtraction,
  type TripListRow,
  type WeekSummary,
} from '../schemas.js';

// Precondition: inputs are zod-parsed ScreenshotExtraction objects (schemas.ts).
// Assembly trusts their shape and only decides identity, dating, and ordering;
// whether the assembled numbers are TRUE is reconcile.ts's job, not ours.

// Vocabulary (module-private, shared by the day-labeling/propagation code):
// - witness / witnessed header: a day header a capture window's frame showed
//   above a row; it dates that row - a day no header witnesses is refused,
//   never guessed.
// - same-day edge: within one window, a row with no label sits under no new
//   header, so it shares the earnings day of the row directly above it.
// - stretch: rows joined by same-day edges (union-find) that provably share
//   one earnings day; one witnessed header dates the whole stretch.
// - island: within one day, a group of capture windows glued by shared rows;
//   disjoint islands vouch for nothing between them (possible scroll gap).

/** Raised when a batch is structurally untrustworthy: conflicting captures,
 * undatable labels, or no weekly summary to date the batch against. */
export class AssemblyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AssemblyError';
  }
}

/** One extraction plus the capture file it came from, so assembly refusals
 * can name the exact screenshot to open. */
export interface SourcedExtraction {
  file: string;
  extraction: ScreenshotExtraction;
}

/** Pair extractions with their capture files (index-aligned, the extract
 * contract: one result per image, in input order). */
export function sourceExtractions(
  images: readonly { file: string }[],
  extractions: readonly ScreenshotExtraction[],
): SourcedExtraction[] {
  if (images.length !== extractions.length) {
    throw new AssemblyError(
      `capture/extraction mismatch: ${String(images.length)} images but ` +
        `${String(extractions.length)} extractions`,
    );
  }
  return images.map(({ file }, index) => {
    const extraction = extractions[index];
    if (extraction === undefined) {
      throw new AssemblyError(`no extraction for ${file} - the batch is not index-aligned`);
    }
    return { file, extraction };
  });
}

export type AssemblyWarning =
  | { kind: 'suspected_scroll_gap'; date: string; message: string }
  | { kind: 'clipped_rows_dropped'; file: string; message: string };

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

/** Sort key within one earnings day: spillover clock times follow the evening.
 * Exported for the CSV store, which must order merged rows by the same rule. */
export function daySortMinutes(timeLabel: string): number {
  const minutes = clockTimeToMinutes(timeLabel);
  return minutes < SPILLOVER_CUTOFF_MIN ? minutes + MINUTES_PER_DAY : minutes;
}

/**
 * Resolve "Wed, Jun 3" to an ISO date. The year comes from the weekly summary
 * (driver decision 2026-07-14): a label's month must be the week's start or end
 * month, and the label's weekday must match the resolved date - anything else
 * is a misread extraction, refused rather than guessed at.
 */
function resolveDayLabel(dayLabel: string, week: WeekSummary): string {
  const match = DAY_LABEL_PATTERN.exec(dayLabel);
  if (!match) {
    throw new AssemblyError(`unparseable day label "${dayLabel}" - expected e.g. "Wed, Jun 3"`);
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
  // and rollover preserves weekday continuity - so the weekday check alone
  // cannot catch it. This date is constructed here, never zod-parsed, so it
  // needs its own round-trip check (shared with the isoDate primitive).
  if (!isRealCalendarDate(isoDate)) {
    throw new AssemblyError(`day label "${dayLabel}" is not a real calendar date`);
  }

  const actualWeekday = weekdayOf(isoDate);
  if (actualWeekday !== labelWeekday) {
    throw new AssemblyError(
      `day label "${dayLabel}" resolves to ${isoDate}, which is a ${actualWeekday} - weekday mismatch, check the extraction`,
    );
  }

  if (isOutsideWeek(isoDate, week)) {
    throw new AssemblyError(
      `day label "${dayLabel}" resolves to ${isoDate}, outside the week ${week.weekStart} to ${week.weekEnd}`,
    );
  }
  return isoDate;
}

/** The capture file behind a trip-list window index, for error messages. */
function captureFile(files: readonly string[], windowIndex: number | undefined): string {
  return windowIndex === undefined ? 'unknown capture' : (files[windowIndex] ?? 'unknown capture');
}

function captureFiles(files: readonly string[], windows: Iterable<number>): string {
  return [...new Set([...windows].map((windowIndex) => captureFile(files, windowIndex)))]
    .sort()
    .join(', ');
}

/** Parse a weekly extraction into the storage shape, refusing with capture
 * context instead of leaking a raw ZodError. Only reachable by data that
 * bypassed extraction validation (e.g. a cache entry written under an older,
 * looser schema) - fresh misreads are already refused and retried upstream. */
function parseWeekSummary(source: SourcedExtraction): WeekSummary {
  try {
    return WeekSummarySchema.parse(source.extraction);
  } catch (error) {
    const reason =
      error instanceof ZodError
        ? error.issues
            .map((issue) =>
              issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message,
            )
            .join('; ')
        : String(error);
    throw new AssemblyError(
      `weekly summary in ${source.file} fails validation (${reason}) - ` +
        `stale cache entry or misread, re-shoot the weekly screen`,
    );
  }
}

function selectWeek(sources: readonly SourcedExtraction[]): WeekSummary {
  const weeklies = sources.filter(
    (source): source is SourcedExtraction & { extraction: WeeklyExtraction } =>
      source.extraction.screenType === 'weekly_summary',
  );
  const [first, ...rest] = weeklies;
  if (first === undefined) {
    throw new AssemblyError(
      'batch has no weekly summary - day labels cannot be dated and the week cannot be built',
    );
  }
  const week = parseWeekSummary(first);
  for (const other of rest) {
    if (canonical(parseWeekSummary(other)) !== canonical(week)) {
      throw new AssemblyError(
        `conflicting weekly summaries for ${week.weekStart} to ${week.weekEnd} ` +
          `(${first.file} vs ${other.file}) - re-shoot the weekly screen`,
      );
    }
  }
  return week;
}

function selectDailies(
  sources: readonly SourcedExtraction[],
  week: WeekSummary,
): DailyExtraction[] {
  const byDate = new Map<string, { file: string; daily: DailyExtraction }>();
  for (const { file, extraction } of sources) {
    if (extraction.screenType !== 'daily_summary') continue;
    // Day labels are range-checked in resolveDayLabel; daily summaries carry
    // their own date and need the same fence, or a stray capture from another
    // week flows on toward the store (review I2).
    if (isOutsideWeek(extraction.date, week)) {
      throw new AssemblyError(
        `daily summary in ${file} is dated ${extraction.date}, outside the week ` +
          `${week.weekStart} to ${week.weekEnd} - a stray capture from another week, ` +
          `remove it or re-shoot the batch`,
      );
    }
    const seen = byDate.get(extraction.date);
    if (seen === undefined) {
      byDate.set(extraction.date, { file, daily: extraction });
    } else if (canonical(seen.daily) !== canonical(extraction)) {
      throw new AssemblyError(
        `conflicting daily summaries for ${extraction.date} ` +
          `(${seen.file} vs ${file}) - re-shoot the daily screen`,
      );
    }
  }
  return [...byDate.values()]
    .map((entry) => entry.daily)
    .sort((a, b) => (a.date < b.date ? -1 : 1));
}

/** One merged row before its day is known: the union of every capture of the
 * same physical row. dayLabel is the union of witnessed labels - absent means
 * no window ever showed a header above this row. */
interface CollectedRow {
  row: TripListRow;
  dayLabel?: string;
  /** The window whose frame showed the header that witnessed dayLabel. */
  labelWindow?: number;
  /** Indices of the capture windows (trip_list extractions) that showed this row. */
  windows: Set<number>;
}

/** A merged row after propagation: its earnings day is proven. */
interface DatedRow {
  row: TripListRow;
  date: string;
  windows: Set<number>;
}

// Identity is day-independent: a labeled capture and a headerless capture of
// the same physical row must merge, so the witnessed day cannot be part of
// the fingerprint.
function rowIdentity(row: TripListRow): string {
  return row.rowKind === 'run'
    ? ['run', row.timeLabel, row.merchant, String(row.totalCents)].join('|')
    : ['other', row.timeLabel, row.label, String(row.amountCents)].join('|');
}

/** Comparison key over the row-internal fields only. dayLabel is excluded:
 * it comes from the section header above the row, which can be out of frame,
 * so two honest captures of one row may legitimately differ on it. */
function pixelKey(row: TripListRow): string {
  const { dayLabel: _witnessed, ...rowInternalFields } = row;
  return canonical(rowInternalFields);
}

function rowName(row: TripListRow): string {
  return row.rowKind === 'run' ? row.merchant : row.label;
}

/** Money fields print in dollars, matching the golden report's convention. */
function formatPixelValue(key: string, value: unknown): string {
  if (value === undefined) return '(missing)';
  if (key.endsWith('Cents') && typeof value === 'number') return `$${(value / 100).toFixed(2)}`;
  return JSON.stringify(value);
}

/** Field-by-field diff of the row-internal fields two captures rendered, so a
 * refusal pinpoints exactly what to look at instead of "something differs". */
function pixelDiff(a: TripListRow, b: TripListRow): string {
  const left = a as unknown as Record<string, unknown>;
  const right = b as unknown as Record<string, unknown>;
  return [...new Set([...Object.keys(left), ...Object.keys(right)])]
    .filter((key) => key !== 'dayLabel' && canonical(left[key]) !== canonical(right[key]))
    .map((key) => {
      const name = key.endsWith('Cents') ? key.slice(0, -'Cents'.length) : key;
      return `${name}: ${formatPixelValue(key, left[key])} vs ${formatPixelValue(key, right[key])}`;
    })
    .join('; ');
}

/** Day pinpoint from whichever capture(s) witnessed a header above the row. */
function dayHint(a: TripListRow, b: TripListRow): string {
  const labels = [...new Set([a.dayLabel, b.dayLabel])].filter(
    (label): label is string => label !== undefined,
  );
  return labels.length === 0 ? '' : ` (day: ${labels.map((label) => `"${label}"`).join(' vs ')})`;
}

function rowDescription(row: TripListRow): string {
  return `"${row.timeLabel} ${rowName(row)}"`;
}

interface CollectedBatch {
  rows: CollectedRow[];
  /** Same-day constraints between row identities: within one window, a row
   * with NO label sits under no new header, so it shares the day of the row
   * directly above it. (A labeled lower row witnesses a boundary instead.) */
  sameDayEdges: [string, string][];
}

/** Merge every trip-list row across windows: identical duplicates collapse
 * (witnessed labels union - one window seeing the header is enough), pixel
 * disagreements and conflicting witnessed labels are refused - never guess
 * which capture is right. */
function collectRows(
  tripLists: readonly TripListExtraction[],
  files: readonly string[],
): CollectedBatch {
  const byIdentity = new Map<string, CollectedRow>();
  const sameDayEdges: [string, string][] = [];
  tripLists.forEach((tripList, windowIndex) => {
    let identityAbove: string | undefined;
    // A frame can never render one physical row twice, so an identity repeat
    // WITHIN a window is two real rows (the same-minute, same-merchant $0
    // double-cancel) - which this identity scheme cannot represent. Twins are
    // deliberately unsupported (driver decision 2026-08-18, rare enough to
    // refuse): refuse by name rather than silently collapse. Pixel-identical
    // pairs are called identical; a same-identity pair with differing pixels
    // gets the field diff, since "identical" would be false on sight. The
    // witnessed day header(s) ride along so a cross-day pair is recognizable
    // from the message alone.
    const seenInWindow = new Map<string, TripListRow>();
    for (const row of tripList.rows) {
      const identity = rowIdentity(row);
      const first = seenInWindow.get(identity);
      if (first !== undefined) {
        const description =
          pixelKey(first) === pixelKey(row)
            ? `two identical rows ${rowDescription(row)}${dayHint(first, row)}`
            : `two rows with the same identity ${rowDescription(row)}${dayHint(first, row)}: ` +
              pixelDiff(first, row);
        throw new AssemblyError(
          `one capture shows ${description} - twin same-minute rows are unsupported; ` +
            `verify the capture (${captureFile(files, windowIndex)})`,
        );
      }
      seenInWindow.set(identity, row);
      const seen = byIdentity.get(identity);
      if (seen === undefined) {
        byIdentity.set(identity, {
          row,
          dayLabel: row.dayLabel,
          labelWindow: row.dayLabel !== undefined ? windowIndex : undefined,
          windows: new Set([windowIndex]),
        });
      } else if (pixelKey(seen.row) !== pixelKey(row)) {
        throw new AssemblyError(
          `two captures disagree about the row ${rowDescription(row)}${dayHint(seen.row, row)}: ` +
            `${pixelDiff(seen.row, row)} - re-shoot that stretch ` +
            `(${captureFiles(files, seen.windows)} vs ${captureFile(files, windowIndex)})`,
        );
      } else if (
        row.dayLabel !== undefined &&
        seen.dayLabel !== undefined &&
        row.dayLabel !== seen.dayLabel
      ) {
        throw new AssemblyError(
          `two captures disagree about the day of ${rowDescription(row)} ` +
            `("${seen.dayLabel}" vs "${row.dayLabel}") - check for the pinned-header trap and re-shoot ` +
            `(${captureFile(files, seen.labelWindow)} vs ${captureFile(files, windowIndex)})`,
        );
      } else {
        seen.windows.add(windowIndex);
        if (seen.dayLabel === undefined && row.dayLabel !== undefined) {
          byIdentity.set(identity, { ...seen, dayLabel: row.dayLabel, labelWindow: windowIndex });
        }
      }
      // Relied-upon ASSUMPTION, not a written contract (the prompt's only
      // top-to-bottom rule is within-row anatomy): rows are trusted to arrive
      // in the frame's visual order, so an unlabeled row - sitting under no
      // new header in this frame - is taken to share the day of the row
      // directly above it. The penny-exact reconcile gate is the backstop if
      // the model ever reorders rows.
      if (identityAbove !== undefined && row.dayLabel === undefined) {
        sameDayEdges.push([identityAbove, identity]);
      }
      identityAbove = identity;
    }
  });
  return { rows: [...byIdentity.values()], sameDayEdges };
}

function describeUnwitnessedStretch(members: readonly CollectedRow[]): string {
  const ordered = [...members].sort(
    (a, b) => daySortMinutes(a.row.timeLabel) - daySortMinutes(b.row.timeLabel),
  );
  const earliest = ordered[0];
  const latest = ordered[ordered.length - 1];
  if (earliest === undefined || latest === undefined || earliest === latest) {
    const only = earliest ?? latest;
    return only === undefined
      ? 'an empty stretch'
      : `the row ${only.row.timeLabel} (${rowName(only.row)})`;
  }
  return (
    `rows between ${latest.row.timeLabel} (${rowName(latest.row)}) ` +
    `and ${earliest.row.timeLabel} (${rowName(earliest.row)})`
  );
}

/** resolveDayLabel, with refusals naming the capture whose frame showed the
 * header - the label text alone does not say which screenshot to open. */
function resolveWitnessedLabel(
  label: string,
  member: CollectedRow,
  week: WeekSummary,
  files: readonly string[],
): string {
  try {
    return resolveDayLabel(label, week);
  } catch (error) {
    if (error instanceof AssemblyError) {
      throw new AssemblyError(
        `${error.message} (witnessed in ${captureFile(files, member.labelWindow)})`,
      );
    }
    throw error;
  }
}

/** Union-find the merged rows into continuous stretches: rows joined by
 * same-day edges (see collectRows) provably share one earnings day. */
function groupContinuousStretches(batch: CollectedBatch): CollectedRow[][] {
  const parent = new Map<string, string>();
  const find = (node: string): string => {
    const above = parent.get(node) ?? node;
    if (above === node) return node;
    const root = find(above);
    parent.set(node, root);
    return root;
  };
  for (const [a, b] of batch.sameDayEdges) {
    parent.set(find(a), find(b));
  }

  const components = new Map<string, CollectedRow[]>();
  for (const entry of batch.rows) {
    const root = find(rowIdentity(entry.row));
    const members = components.get(root);
    if (members === undefined) components.set(root, [entry]);
    else members.push(entry);
  }
  return [...components.values()];
}

/** Resolve the single witnessed date of one continuous stretch, refusing an
 * unwitnessed stretch (no header reaches it) or disagreeing witnesses. */
function resolveStretchDate(
  members: readonly CollectedRow[],
  week: WeekSummary,
  files: readonly string[],
): string {
  // Witness map: each resolved date -> the window(s) whose frame showed the
  // header, so refusals can name the exact screenshot(s) to open.
  const witnessWindows = new Map<string, Set<number>>();
  for (const member of members) {
    if (member.dayLabel === undefined) continue;
    const isoDate = resolveWitnessedLabel(member.dayLabel, member, week, files);
    const windows = witnessWindows.get(isoDate) ?? new Set<number>();
    if (member.labelWindow !== undefined) windows.add(member.labelWindow);
    witnessWindows.set(isoDate, windows);
  }
  const witnessedDates = [...witnessWindows.keys()].sort();
  const [date, ...conflicting] = witnessedDates;
  if (date === undefined) {
    throw new AssemblyError(
      `day for ${describeUnwitnessedStretch(members)} is unwitnessed - ` +
        `no visible header reaches it through overlapping windows; re-shoot that stretch ` +
        `(captured in ${captureFiles(
          files,
          members.flatMap((member) => [...member.windows]),
        )})`,
    );
  }
  if (conflicting.length > 0) {
    throw new AssemblyError(
      `witnessed headers disagree within one continuous stretch ` +
        `(${describeUnwitnessedStretch(members)} resolves to ${witnessedDates.join(' and ')}) - ` +
        `check the extractions and re-shoot ` +
        `(${witnessedDates
          .map((day) => captureFiles(files, witnessWindows.get(day) ?? []))
          .join(' vs ')})`,
    );
  }
  return date;
}

/**
 * Prove each merged row's earnings day. Witnessed headers date their own rows;
 * same-day edges (see collectRows) carry a day through headerless stretches
 * that the capture windows prove are continuous. A connected stretch that no
 * witnessed header reaches is refused by name - the day is genuinely not in
 * the captured pixels, and guessing is reconcile's enemy.
 */
function propagateDays(
  batch: CollectedBatch,
  week: WeekSummary,
  files: readonly string[],
): DatedRow[] {
  return groupContinuousStretches(batch).flatMap((members) => {
    const date = resolveStretchDate(members, week, files);
    return members.map((member) => ({ row: member.row, date, windows: member.windows }));
  });
}

/** The last row of each island and the first row of the next, in day order -
 * the exact stretches no capture window vouches for.
 * Precondition: islandOf must be the post-union find - every window of a day
 * already glued to its final root - or rows would be grouped mid-merge. */
function describeGapBoundaries(
  dayRows: readonly DatedRow[],
  islandOf: (windowIndex: number) => number,
): string {
  const islands = new Map<number, DatedRow[]>();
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
    .sort((a, b) => daySortMinutes(a.first.row.timeLabel) - daySortMinutes(b.first.row.timeLabel));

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
function detectScrollGaps(rows: readonly DatedRow[]): AssemblyWarning[] {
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
        message: `${date}: ${String(components.size)} groups of capture windows cover this day without overlapping rows - no coverage ${describeGapBoundaries(dayRows, find)}; re-shoot a bridging window`,
      },
    ];
  });
}

function toRun(entry: DatedRow, row: RunRow): Run {
  const { timeLabel, durationSec, merchant, type, miles, totalCents, tipCents, tollCents, status } =
    row;
  return RunSchema.parse({
    earningsDate: entry.date,
    startTime: timeLabel,
    durationMin: Math.round(durationSec / SECONDS_PER_MINUTE),
    // The row's own "$X.XX Toll" line, already inside totalCents (absent line
    // = 0 at extraction); informational only - never part of any checksum.
    tollCents,
    merchant,
    type,
    miles,
    totalCents,
    tipCents,
    status,
    dropoffArea: row.dropoffArea,
  });
}

function toOtherEarning(entry: DatedRow, row: OtherEarningsRow): AssembledOtherEarning {
  return {
    date: entry.date,
    timeLabel: row.timeLabel,
    label: row.label,
    amountCents: row.amountCents,
  };
}

type AssembledRow =
  { kind: 'run'; run: Run } | { kind: 'other_earnings'; otherEarning: AssembledOtherEarning };

/** THE single partition point from trip-list row variants to dataset output.
 * The never default turns a future third rowKind into a compile error right
 * here, instead of a row silently missing from runs/otherEarnings (I6) - the
 * old filter-style guards (`!== 'run' return null`) compiled clean and
 * dropped it. When this fires, also survey rowIdentity/rowName above and
 * viewer.formatTripListRow - they narrow non-exhaustively by design (worst
 * case a visible mis-render, never a dropped row). */
function toAssembledRow(entry: DatedRow): AssembledRow {
  switch (entry.row.rowKind) {
    case 'run':
      return { kind: 'run', run: toRun(entry, entry.row) };
    case 'other_earnings':
      return { kind: 'other_earnings', otherEarning: toOtherEarning(entry, entry.row) };
    default: {
      const unreachable: never = entry.row;
      throw new Error(`unhandled rowKind: ${JSON.stringify(unreachable)}`);
    }
  }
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
 * Uber's own earnings-day headers - witnessed directly or propagated through
 * proven-continuous stretches, never guessed - sorted spillover-aware, with
 * coverage concerns (suspected scroll gaps, clipped-row drops) surfaced as
 * warnings - data, not exceptions.
 */
export function assemble(sources: readonly SourcedExtraction[]): AssembledDataset {
  const week = selectWeek(sources);
  const tripListSources = sources.filter(
    (source): source is SourcedExtraction & { extraction: TripListExtraction } =>
      source.extraction.screenType === 'trip_list',
  );
  const tripLists = tripListSources.map((source) => source.extraction);
  const tripListFiles = tripListSources.map((source) => source.file);

  const collected = propagateDays(collectRows(tripLists, tripListFiles), week, tripListFiles);
  // Clip accounting (I5): a dropped money row resurfaces as a reconcile
  // refusal, but a clipped $0 cancel has no checksum to break - this warning
  // is its only trace.
  const clipWarnings: AssemblyWarning[] = tripListSources
    .filter((source) => source.extraction.clippedRowCount > 0)
    .map((source) => ({
      kind: 'clipped_rows_dropped',
      file: source.file,
      message:
        `${source.file}: ${String(source.extraction.clippedRowCount)} clipped row(s) dropped ` +
        '(NOT_IN_FRAME) - the overlap rule promises a neighboring frame shows them whole; ' +
        'a clipped $0 cancel has no checksum backstop, so verify coverage or re-shoot',
    }));
  const warnings = [...detectScrollGaps(collected), ...clipWarnings];

  const assembledRows = collected.map(toAssembledRow);

  const runs = assembledRows
    .flatMap((assembled) => (assembled.kind === 'run' ? [assembled.run] : []))
    .sort((a, b) =>
      byDateThenTime(
        { date: a.earningsDate, time: a.startTime },
        { date: b.earningsDate, time: b.startTime },
      ),
    );

  const otherEarnings = assembledRows
    .flatMap((assembled) => (assembled.kind === 'other_earnings' ? [assembled.otherEarning] : []))
    .sort((a, b) =>
      byDateThenTime({ date: a.date, time: a.timeLabel }, { date: b.date, time: b.timeLabel }),
    );

  const days = selectDailies(sources, week).map((daily) =>
    toDaySummary(
      daily,
      runs.filter((run) => run.earningsDate === daily.date && run.status === 'completed').length,
    ),
  );

  return { runs, days, week, otherEarnings, warnings };
}
