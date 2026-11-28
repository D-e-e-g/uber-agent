import { z, type ZodError } from 'zod';

export const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
// Uber renders clock times as "4:18 PM" - no leading zero, uppercase meridiem.
export const CLOCK_TIME_PATTERN = /^(?:1[0-2]|[1-9]):[0-5]\d [AP]M$/;

/** JS Date silently rolls impossible dates over (2026-02-31 -> Mar 3) instead
 * of failing, which would hand downstream weekday checks a plausible-looking
 * date - so every date field must round-trip to the same month and day.
 * Exported for assembly's day-label guard, which constructs date strings that
 * never pass through this module's schemas. Total on strings: any garbage
 * input yields NaN comparisons and returns false. */
export function isRealCalendarDate(value: string): boolean {
  const month = Number(value.slice(5, 7));
  const dayOfMonth = Number(value.slice(8, 10));
  const parsed = new Date(`${value}T00:00:00Z`);
  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.getUTCMonth() + 1 === month &&
    parsed.getUTCDate() === dayOfMonth
  );
}

/** Shared by every dated row, including the weather store's. */
export const IsoDateSchema = z
  .string()
  .regex(ISO_DATE_PATTERN, 'expected YYYY-MM-DD')
  .refine(isRealCalendarDate, { message: 'not a real calendar date' });
const clockTime = z.string().regex(CLOCK_TIME_PATTERN, 'expected h:MM AM/PM');
const cents = z.number().int().nonnegative();
/** Exported for the typed-minutes store, which shares the day summary's rule. */
export const WholeMinutesSchema = z.number().int().nonnegative();
const wholeCount = z.number().int().nonnegative();

/** Extraction sentinel: the model writes this for a field cut off at the
 * screenshot's frame edge. Rows carrying it are dropped before validation
 * (extractImages); the guard below makes a leaked sentinel fail loudly if
 * that filter ever regresses. "Unknown" is NOT the sentinel - it is the
 * app's own rendering (e.g. a canceled run's dropoff) and stays legal. */
export const NOT_IN_FRAME = 'NOT_IN_FRAME';

/** Catches the sentinel in ANY casing/spacing the model might write
 * ("not in frame", "Not-In-Frame", "NotInFrame") - the model bends literals,
 * and a mangled sentinel must never read as a real street or merchant. No
 * genuine Uber screen text matches this sequence. */
export const NOT_IN_FRAME_PATTERN = /not[\s_-]?in[\s_-]?frame/i;

const nonemptyString = z
  .string()
  .min(1)
  .refine((value) => !NOT_IN_FRAME_PATTERN.test(value), {
    message: `must not contain the ${NOT_IN_FRAME} sentinel (in any casing)`,
  });

// unfulfilled (web capture, M5): Uber lists the run at $0 with 0 minutes and
// a real dropoff - accepted, never delivered. Not a cancel in the app's words,
// but every non-completed rule (no tip, no $/hr) treats it as one.
export const RunStatusSchema = z.enum([
  'completed',
  'customer_canceled_paid',
  'driver_canceled',
  'unfulfilled',
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

const DAYS_OF_WEEK = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;

// Shared refinements
type PayingRow = { totalCents: number; tipCents: number; status: RunStatus };
const tipWithinTotal = (row: PayingRow) => row.tipCents <= row.totalCents;
const TIP_WITHIN_TOTAL_MESSAGE = 'tip cannot exceed total';
// Where the toll sits depends on where the row was read. In the app's trip
// list (screenshots) the toll reimbursement is part of the payout, so it can
// never exceed it. On the website's trip card the toll is paid back BESIDE
// the pay ("Your earnings", then "Refunds: Toll", then "Trip balance"), so
// it has no bound in the pay (his call of 2026-11-26: all 27 toll cards of
// his 2026 captures print it that way, one of them larger than its run's
// pay). A website row is one with a runUuid; normalize.ts still refuses a
// card that prints a toll inside the pay which does not fit.
type TollRow = { tipCents: number; tollCents: number; totalCents: number; runUuid?: string };
const isWebsiteRow = (row: TollRow) => row.runUuid !== undefined;
const tollWithinTotal = (row: TollRow) => isWebsiteRow(row) || row.tollCents <= row.totalCents;
const TOLL_WITHIN_TOTAL_MESSAGE = 'toll cannot exceed total';
// In the app's list tip and toll are both components INSIDE the total, so
// their sum must fit too - the per-field checks alone would miss a joint
// overflow. The toll participates in no reconcile checksum: this is its
// structural guard on an app row, and normalize.ts holds a website card's
// toll to the card's own figures (inside the pay: it fits; beside it: the
// trip balance is the pay plus the refunds).
const componentsWithinTotal = (row: TollRow) =>
  isWebsiteRow(row) || row.tipCents + row.tollCents <= row.totalCents;
const COMPONENTS_WITHIN_TOTAL_MESSAGE = 'tip plus toll cannot exceed total';
// A canceled run can carry money - a customer cancel's fee, or the fee the
// app pays on some driver cancels ("$4.00 · Shop and pay · You canceled",
// week 2026-08-24) - but never a tip: nobody tips a run that did not happen.
// The old "driver-canceled runs pay $0" rule made the extraction retry loop
// zero a real fee and the day stopped summing. This one is a rendering
// assumption too, held only for early feedback: reconcile's day_tips checksum
// is the real backstop, and it fails loudly if the app ever tips a cancel.
const canceledRunsCarryNoTip = (row: PayingRow) => row.status === 'completed' || row.tipCents === 0;
const CANCELED_TIP_MESSAGE = 'canceled runs carry no tip';

// The web fields describe one captured row: a row with a uuid but no trip
// count (or the reverse) is a hand edit, not a capture.
const webFieldsTogether = (row: { runUuid?: string; tripsInRun?: number }) =>
  (row.runUuid === undefined) === (row.tripsInRun === undefined);
const WEB_FIELDS_TOGETHER_MESSAGE = 'run_uuid and trips_in_run come together or not at all';

type MoneyBreakdown = {
  netFareCents: number;
  otherEarningsCents: number;
  tipCents: number;
  totalCents: number;
};
const breakdownSumsToTotal = (s: MoneyBreakdown) =>
  s.netFareCents + s.otherEarningsCents + s.tipCents === s.totalCents;
const BREAKDOWN_MESSAGE = 'net fare + other earnings + tip must equal total';

type MinuteFields = { onlineMin: number | null; activeMin: number | null };
export const activeWithinOnline = (s: MinuteFields) =>
  s.onlineMin === null || s.activeMin === null || s.activeMin <= s.onlineMin;
export const ACTIVE_WITHIN_ONLINE_MESSAGE = 'active minutes cannot exceed online minutes';

/** The minutes of a stored day or week: null when they were never captured
 * (a week pulled from the website with no minutes typed for a day). Unknown
 * is never 0: a rate over it is unknown too. */
const StoredMinutesSchema = WholeMinutesSchema.nullable();
const minutesKnownTogether = (s: MinuteFields) => (s.onlineMin === null) === (s.activeMin === null);
const MINUTES_TOGETHER_MESSAGE = 'online and active minutes are known together or not at all';

// Shared by the storage AND extraction weekly schemas: a swapped-dates misread
// must be refused at extraction time (so it is retried, not cached as good),
// not first at assembly.
/** A pay week's two dates; shared with the web client's feed request. */
export type WeekBounds = { weekStart: string; weekEnd: string };
const weekEndsAfterStart = (week: WeekBounds) => week.weekStart < week.weekEnd;
const WEEK_ORDER_MESSAGE = 'week must end after it starts';

// Fields shared by a stored run row and a trip-list extraction row.
// tollCents: the row's own "$X.XX Toll" line, a reimbursement: already inside
// totalCents on a row read from the app's list, beside it on a website row
// whose trip card lists it under Refunds; a fully visible row without the
// line states 0 (like tips).
const runCore = {
  merchant: nonemptyString,
  type: nonemptyString,
  miles: z.number().nonnegative(),
  totalCents: cents,
  tipCents: cents,
  tollCents: cents,
  status: RunStatusSchema,
  dropoffArea: nonemptyString,
};

// One row of runs.csv (live store and golden/ share the format): a RUN = one accepted offer with one payout,
// bundling 1-8+ Uber "trips" (deliveries). The two optional fields are the web
// capture's (D6): the site's row uuid (the dedupe and re-pull key) and the
// number of Uber trips the run bundled; screenshot-ingested rows have neither.
export const RunSchema = z
  .object({
    earningsDate: IsoDateSchema,
    startTime: clockTime,
    durationMin: WholeMinutesSchema,
    ...runCore,
    runUuid: z.string().min(1).optional(),
    tripsInRun: wholeCount.optional(),
  })
  .refine(webFieldsTogether, { message: WEB_FIELDS_TOGETHER_MESSAGE })
  .refine(tipWithinTotal, { message: TIP_WITHIN_TOTAL_MESSAGE })
  .refine(tollWithinTotal, { message: TOLL_WITHIN_TOTAL_MESSAGE })
  .refine(componentsWithinTotal, { message: COMPONENTS_WITHIN_TOTAL_MESSAGE })
  .refine(canceledRunsCarryNoTip, { message: CANCELED_TIP_MESSAGE });
export type Run = z.infer<typeof RunSchema>;

const summaryMoneyFields = {
  netFareCents: cents,
  otherEarningsCents: cents,
  tipCents: cents,
  totalCents: cents,
};

// One row of days.csv (one earnings-day, bounded by Uber's ~4 AM shift
// boundary, not midnight).
export const DaySummarySchema = z
  .object({
    date: IsoDateSchema,
    dayOfWeek: z.enum(DAYS_OF_WEEK),
    onlineMin: StoredMinutesSchema,
    activeMin: StoredMinutesSchema,
    uberTripCount: wholeCount,
    completedRuns: wholeCount,
    ...summaryMoneyFields,
  })
  .refine(minutesKnownTogether, { message: MINUTES_TOGETHER_MESSAGE })
  .refine(activeWithinOnline, { message: ACTIVE_WITHIN_ONLINE_MESSAGE })
  .refine(breakdownSumsToTotal, { message: BREAKDOWN_MESSAGE });
export type DaySummary = z.infer<typeof DaySummarySchema>;

// One row of weeks.csv (one Uber pay week, from the weekly summary screen).
export const WeekSummarySchema = z
  .object({
    weekStart: IsoDateSchema,
    weekEnd: IsoDateSchema,
    onlineMin: StoredMinutesSchema,
    activeMin: StoredMinutesSchema,
    uberTripCount: wholeCount,
    points: wholeCount,
    ...summaryMoneyFields,
  })
  .refine(weekEndsAfterStart, { message: WEEK_ORDER_MESSAGE })
  .refine(minutesKnownTogether, { message: MINUTES_TOGETHER_MESSAGE })
  .refine(activeWithinOnline, { message: ACTIVE_WITHIN_ONLINE_MESSAGE })
  .refine(breakdownSumsToTotal, { message: BREAKDOWN_MESSAGE });
export type WeekSummary = z.infer<typeof WeekSummarySchema>;

/** Inclusive week membership: weekStart and weekEnd both belong to the week.
 * Every fence (day labels, daily summaries, the reconcile gate) shares this
 * predicate so a single boundary test guards all of them. Safe as a string
 * comparison: IsoDateSchema zod-enforces zero-padded YYYY-MM-DD, where lexicographic
 * order equals chronological order. */
export function isOutsideWeek(
  date: string,
  week: Pick<WeekSummary, 'weekStart' | 'weekEnd'>,
): boolean {
  return date < week.weekStart || date > week.weekEnd;
}

// --- Per-image extraction output (what the LLM must return per screenshot) ---

// dayLabel is Uber's own section header (e.g. "Fri, Jun 5") - the authority
// for earnings-day binning. It is optional: absent means no header was visible
// in the frame (assembly resolves the day via window stitching), while an empty
// string stays illegal. durationSec stores the raw "MM min SS sec" value;
// legacy duration_min rounding happens downstream.
const RunRowSchema = z
  .object({
    rowKind: z.literal('run'),
    dayLabel: nonemptyString.optional(),
    timeLabel: clockTime,
    durationSec: z.number().int().nonnegative(),
    ...runCore,
  })
  .refine(tipWithinTotal, { message: TIP_WITHIN_TOTAL_MESSAGE })
  .refine(tollWithinTotal, { message: TOLL_WITHIN_TOTAL_MESSAGE })
  .refine(componentsWithinTotal, { message: COMPONENTS_WITHIN_TOTAL_MESSAGE })
  .refine(canceledRunsCarryNoTip, { message: CANCELED_TIP_MESSAGE });
export type RunRow = z.infer<typeof RunRowSchema>;

// "Other earnings" (e.g. Earnings Guarantee) appear as timestamped line items
// inside a day's section of the trip list.
const OtherEarningsRowSchema = z.object({
  rowKind: z.literal('other_earnings'),
  dayLabel: nonemptyString.optional(),
  timeLabel: clockTime,
  label: nonemptyString,
  amountCents: cents,
});
export type OtherEarningsRow = z.infer<typeof OtherEarningsRowSchema>;

export const TripListRowSchema = z.discriminatedUnion('rowKind', [
  RunRowSchema,
  OtherEarningsRowSchema,
]);
export type TripListRow = z.infer<typeof TripListRowSchema>;

const TripListExtractionSchema = z.object({
  screenType: z.literal('trip_list'),
  // The white calendar/date-range button (an earnings-day window, e.g. "6/6-6/7").
  rangeLabel: nonemptyString.optional(),
  rows: z.array(TripListRowSchema),
  // Rows the extractor dropped as clipped (NOT_IN_FRAME), counted so the loss
  // is never silent (I5). Extractor-owned: set from the actual filter, never
  // trusted from the raw reply. Defaults to 0 so cache entries written before
  // clip accounting still validate (empty invalidation set).
  clippedRowCount: wholeCount.default(0),
});

// The selected day is shown only by the highlighted blue bar - `date` is a
// visual read and gets verified by reconciliation downstream.
const DailySummaryExtractionSchema = z
  .object({
    screenType: z.literal('daily_summary'),
    date: IsoDateSchema,
    onlineMin: WholeMinutesSchema,
    activeMin: WholeMinutesSchema,
    uberTripCount: wholeCount,
    points: wholeCount.optional(),
    ...summaryMoneyFields,
  })
  .refine(activeWithinOnline, { message: ACTIVE_WITHIN_ONLINE_MESSAGE })
  .refine(breakdownSumsToTotal, { message: BREAKDOWN_MESSAGE });

const WeeklySummaryExtractionSchema = z
  .object({
    screenType: z.literal('weekly_summary'),
    weekStart: IsoDateSchema,
    weekEnd: IsoDateSchema,
    onlineMin: WholeMinutesSchema,
    activeMin: WholeMinutesSchema,
    uberTripCount: wholeCount,
    points: wholeCount,
    ...summaryMoneyFields,
  })
  .refine(weekEndsAfterStart, { message: WEEK_ORDER_MESSAGE })
  .refine(activeWithinOnline, { message: ACTIVE_WITHIN_ONLINE_MESSAGE })
  .refine(breakdownSumsToTotal, { message: BREAKDOWN_MESSAGE });

export const ScreenshotExtractionSchema = z.discriminatedUnion('screenType', [
  TripListExtractionSchema,
  DailySummaryExtractionSchema,
  WeeklySummaryExtractionSchema,
]);
export type ScreenshotExtraction = z.infer<typeof ScreenshotExtractionSchema>;

/** One line of detail for a refused value: each issue reads "field: message"
 * (path-less issues keep the bare message), joined by "; " - never zod's
 * raw multi-line issue dump. Shared by every boundary that rewraps a ZodError
 * with its own context (store row errors, assembly refusals). */
export function describeZodIssues(error: ZodError): string {
  return listZodIssues(error).join('; ');
}

/** One line per issue, "path: message" (the message alone at the root). */
export function listZodIssues(error: ZodError): string[] {
  return error.issues.map((issue) =>
    issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message,
  );
}
