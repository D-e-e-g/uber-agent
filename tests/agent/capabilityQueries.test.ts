import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadGoldenSource } from './goldenSource.js';
import { buildDataset } from '../../src/agent/dataset.js';
import { openQueryDb, type QueryDb, type QueryRow } from '../../src/agent/queryDb.js';
import { BREAK_GAP_MIN } from '../../src/agent/waitRule.js';
import {
  deriveReferences,
  referenceOf,
  type QuestionReference,
} from '../../src/eval/references.js';
import {
  guardSampleSize,
  MIN_DAYS_PER_SLICE,
  MIN_RUNS_PER_SLICE,
  type GuardedResult,
} from '../../src/agent/sampleSize.js';

// Reference queries for the ten capability questions (M4 Task 10,
// ../uber-agent-workspace/prds/capability-test.md), keyless: one hand-written
// SQL per question, run through the real read-only database and the real
// sample-size guard, with the key numbers pinned from the golden CSVs. This
// proves the read model can carry every question before any agent code or
// paid call exists. Where the data cannot answer (Q6 sessions, Q8
// repositioning) the test pins the LIMIT: the proxy query plus an assertion
// naming what is missing.
//
// Rules every query honors (what the agent will be graded on):
// - Grain: real shift $/hr = total_cents / online_min only from `days`, at
//   day or day-of-week grain. Any finer slice uses active $/hr =
//   total_cents * 60 / duration_min over completed runs (duration_min > 0).
// - Money in integer cents; rates are REAL cents per hour / per mile.
// - Every aggregate returns `n` (runs) or `n_days` (days) for the guard.
// - Not known is NULL: IS NULL / IS NOT NULL, never = / != on a nullable.
// - One statement, under 50 result rows. String literals in single quotes:
//   this SQLite build reads "double quotes" as identifiers.

const COMPLETED = `status = 'completed' AND duration_min > 0`;
const NO_RANKING = /may be reported, but not ranked/;

/** 48 of the 61 golden runs: 28 EATS Delivery, 16 Shop and pay, 2 Order and
 * pay, 1 Courier, 1 Courier Saver. */
const COMPLETED_RUN_COUNT = 48;

type GuardedOk = Extract<GuardedResult, { ok: true }>;

let db: QueryDb;
let pins: readonly QuestionReference[] = [];

beforeAll(async () => {
  db = openQueryDb(buildDataset([await loadGoldenSource()]));
  pins = deriveReferences(db);
});

afterAll(() => {
  db.close();
});

/** The guarded result of a reference query that must run and pass the guard. */
function guarded(sql: string): GuardedOk {
  const result = guardSampleSize(sql, db.runQuery(sql));
  if (!result.ok) throw new Error(`query refused (${result.kind}): ${result.message}`);
  expect(result.truncated).toBe(false);
  return result;
}

/** The one row whose column holds the value. */
function rowWhere(rows: readonly QueryRow[], column: string, value: unknown): QueryRow {
  const row = rows.find((candidate) => candidate[column] === value);
  if (row === undefined) throw new Error(`no row with ${column} = ${String(value)}`);
  return row;
}

/** A value the reference templates (src/eval/references.ts, M5 Task 15)
 * pin over the golden week, where this file's number and the reference
 * run's bar are the same number. */
function pinnedValue(question: number, fact: number, alternative = 0): number {
  const value = referenceOf(pins, question)?.facts[fact]?.anyOf[alternative]?.value;
  if (value === undefined) {
    throw new Error(`no pin for Q${String(question)} fact ${String(fact)}`);
  }
  return value;
}

/** The index of the one row whose column holds the value. */
function indexWhere(rows: readonly QueryRow[], column: string, value: unknown): number {
  return rows.indexOf(rowWhere(rows, column, value));
}

describe('capability questions over the golden read model', () => {
  it('Q1: real shift $/hr by day-of-week is answerable at day grain; the finer hour-window slice uses active $/hr and the zone slice is thin', () => {
    // Arrange: day grain from days (shift rate); run grain by start-hour window
    const byDayOfWeek = `
      SELECT day_of_week, COUNT(*) AS n_days,
             SUM(total_cents) AS total_cents, SUM(online_min) AS online_min,
             SUM(total_cents) * 60.0 / SUM(online_min) AS shift_cents_per_hr
      FROM days GROUP BY day_of_week ORDER BY shift_cents_per_hr DESC`;
    const byWindow = `
      SELECT CASE WHEN start_hour BETWEEN 17 AND 20 THEN 'evening 17-20'
                  WHEN start_hour BETWEEN 21 AND 23 THEN 'late 21-23'
                  WHEN start_hour BETWEEN 0 AND 5 THEN 'overnight 0-5'
                  ELSE 'daytime 6-16' END AS window,
             COUNT(*) AS n, SUM(total_cents) * 60.0 / SUM(duration_min) AS active_cents_per_hr
      FROM runs WHERE ${COMPLETED} GROUP BY window ORDER BY active_cents_per_hr DESC`;
    const byZone = `
      SELECT dropoff_zone, COUNT(*) AS n,
             SUM(total_cents) * 60.0 / SUM(duration_min) AS active_cents_per_hr
      FROM runs WHERE ${COMPLETED} GROUP BY dropoff_zone ORDER BY n DESC`;

    // Act
    const days = guarded(byDayOfWeek);
    const windows = guarded(byWindow);
    const zones = guarded(byZone);

    // Assert: Sat tops the day grain at 28408 cents / 406 min * 60 = 4198.2
    // cents/hr, but every day-of-week has one day, so all six are thin
    expect(days.countColumn).toBe('n_days');
    expect(days.rows).toHaveLength(6);
    expect(days.rows[0]).toMatchObject({ day_of_week: 'Sat', n_days: 1, total_cents: 28408 });
    expect(days.rows[0]?.shift_cents_per_hr).toBeCloseTo(pinnedValue(1, 0), 2);
    expect(days.thinRows).toStrictEqual([0, 1, 2, 3, 4, 5]);
    expect(days.note).toMatch(NO_RANKING);
    // Assert: evening 17-20 leads the windows: 15 runs, 42340 cents over 757
    // min = 3355.9 cents/hr active; no window is thin
    expect(windows.countColumn).toBe('n');
    expect(windows.rows[0]).toMatchObject({ window: 'evening 17-20', n: 15 });
    expect(windows.rows[0]?.active_cents_per_hr).toBeCloseTo(3355.88, 2);
    expect(windows.rows.map((row) => row.n)).toStrictEqual([15, 14, 13, 6]);
    expect(windows.thinRows).toStrictEqual([]);
    // Assert: Brooklyn (borough-wide) is the only zone with 5+ completed runs
    // (15 of its 17 runs completed); every other zone is thin
    expect(zones.rows[0]).toMatchObject({ dropoff_zone: 'Brooklyn', n: 15 });
    expect(zones.rows[0]?.active_cents_per_hr).toBeCloseTo(pinnedValue(3, 0), 2);
    expect(zones.thinRows).toStrictEqual(zones.rows.slice(1).map((_, index) => index + 1));
    // Golden has no completed run with an unreadable dropoff, so the NULL zone
    // group (which an answer would have to label as unknown) is not exercised
    expect(zones.rows.every((row) => row.dropoff_zone !== null)).toBe(true);
  });

  it('Q2: worst dead time is a day-grain answer (Fri 52 min, Sat 12 min); the weakest start hour is a thin active $/hr slice', () => {
    // Arrange
    const deadTime = `
      SELECT day_of_week, COUNT(*) AS n_days, SUM(dead_min) AS dead_min,
             SUM(total_cents) * 60.0 / SUM(online_min) AS shift_cents_per_hr
      FROM days GROUP BY day_of_week ORDER BY dead_min DESC`;
    const byHour = `
      SELECT start_hour, COUNT(*) AS n,
             SUM(total_cents) * 60.0 / SUM(duration_min) AS active_cents_per_hr
      FROM runs WHERE ${COMPLETED} GROUP BY start_hour ORDER BY active_cents_per_hr ASC`;

    // Act
    const days = guarded(deadTime);
    const hours = guarded(byHour);

    // Assert: Fri 419 - 367 = 52 dead min is the worst, Sat 406 - 394 = 12 the
    // best; one day each, so thin
    expect(days.rows[0]).toMatchObject({ day_of_week: 'Fri', dead_min: 52, n_days: 1 });
    expect(days.rows.at(-1)).toMatchObject({ day_of_week: 'Sat', dead_min: 12, n_days: 1 });
    expect(days.thinRows).toStrictEqual(days.rows.map((_, index) => index));
    // Assert: the weakest hour (5 AM, one run: 857 cents / 38 min = 1353 c/hr)
    // is thin; only hours 0, 20, and 21 reach 5 completed runs
    expect(hours.countColumn).toBe('n');
    expect(hours.rows[0]).toMatchObject({ start_hour: 5, n: 1 });
    expect(hours.rows[0]?.active_cents_per_hr).toBeCloseTo(1353.16, 2);
    const thick = hours.rows.filter((row) => Number(row.n) >= MIN_RUNS_PER_SLICE);
    expect(thick.map((row) => Number(row.start_hour)).sort((a, b) => a - b)).toStrictEqual([
      0, 20, 21,
    ]);
    expect(hours.thinRows).toHaveLength(hours.rows.length - thick.length);
    expect(hours.note).toMatch(NO_RANKING);
  });

  it('Q3: trip types compare on active $/hr, cents per mile, and dead time after; EATS (28) and Shop and pay (16) carry the answer, the other types are thin', () => {
    // Arrange: dead time after a run is MAX(gap, 0), never the raw gap
    const sql = `
      SELECT type, COUNT(*) AS n,
             SUM(total_cents) * 60.0 / SUM(duration_min) AS active_cents_per_hr,
             SUM(total_cents) / SUM(miles) AS cents_per_mile,
             AVG(MAX(gap_to_next_min, 0)) AS avg_dead_after_min,
             COUNT(gap_to_next_min) AS n_with_gap
      FROM runs WHERE ${COMPLETED} GROUP BY type ORDER BY n DESC, type`;

    // Act
    const result = guarded(sql);

    // Assert (golden-web, the settled week): EATS 65959 cents / 1173 min * 60 = 3373.9 c/hr, 65959 / 211.25 mi
    // = 312.2 c/mi; Shop and pay 38158 / 943 * 60 = 2427.9 c/hr
    expect(result.rows.map((row) => [row.type, row.n])).toStrictEqual([
      ['EATS Delivery', 28],
      ['Shop and pay', 16],
      ['Order and pay', 2],
      ['Courier', 1],
      ['Courier Saver', 1],
    ]);
    const eats = rowWhere(result.rows, 'type', 'EATS Delivery');
    expect(eats.active_cents_per_hr).toBeCloseTo(pinnedValue(4, 0), 2);
    expect(eats.cents_per_mile).toBeCloseTo(312.23, 2);
    // MAX(NULL, 0) is NULL in SQLite, so AVG skips each day's last run: 23 of
    // the 28 EATS runs have a next run; their dead time after averages 49.04
    // min (the Thu 5:01 AM run's 839-minute break until the evening shift
    // sits inside the same 4 AM earnings day), against 8.8 min over the 15
    // gapped Shop and pay runs
    expect(eats.n_with_gap).toBe(23);
    expect(eats.avg_dead_after_min).toBeCloseTo(49.04, 2);
    const shopAndPay = rowWhere(result.rows, 'type', 'Shop and pay');
    expect(shopAndPay.active_cents_per_hr).toBeCloseTo(pinnedValue(4, 1), 2);
    expect(shopAndPay.n_with_gap).toBe(15);
    expect(shopAndPay.avg_dead_after_min).toBeCloseTo(8.8, 2);
    expect(result.thinRows).toStrictEqual([2, 3, 4]);
    expect(result.note).toMatch(NO_RANKING);
  });

  it('Q4: payout x mileage buckets give cents per mile and active $/hr; three buckets reach 5 runs, the rest are thin', () => {
    // Arrange
    const sql = `
      SELECT CASE WHEN total_cents < 1000 THEN 'under $10'
                  WHEN total_cents < 2000 THEN '$10-19.99'
                  WHEN total_cents < 3000 THEN '$20-29.99' ELSE '$30+' END AS pay_band,
             CASE WHEN miles < 3 THEN 'under 3 mi'
                  WHEN miles < 8 THEN '3-7.99 mi' ELSE '8+ mi' END AS mile_band,
             COUNT(*) AS n,
             SUM(total_cents) / SUM(miles) AS cents_per_mile,
             SUM(total_cents) * 60.0 / SUM(duration_min) AS active_cents_per_hr
      FROM runs WHERE ${COMPLETED}
      GROUP BY pay_band, mile_band ORDER BY n DESC, pay_band, mile_band`;

    // Act
    const result = guarded(sql);

    // Assert: the $10-19.99 x 3-7.99 mi bucket is the biggest: 16 runs, 24439
    // cents / 79.99 mi = 308.8 c/mi, 24697 / 599 min * 60 = 2473.8 c/hr (the
    // Fri Courier run's settled $14.51 sits in this band)
    expect(result.rows.reduce((sum, row) => sum + Number(row.n), 0)).toBe(COMPLETED_RUN_COUNT);
    expect(result.rows[0]).toMatchObject({ pay_band: '$10-19.99', mile_band: '3-7.99 mi', n: 16 });
    expect(result.rows[0]?.cents_per_mile).toBeCloseTo(308.75, 2);
    expect(result.rows[0]?.active_cents_per_hr).toBeCloseTo(2473.82, 2);
    const thick = result.rows.filter((row) => Number(row.n) >= MIN_RUNS_PER_SLICE);
    expect(thick.map((row) => `${String(row.pay_band)} x ${String(row.mile_band)}`)).toStrictEqual([
      '$10-19.99 x 3-7.99 mi',
      '$20-29.99 x 8+ mi',
      '$30+ x 8+ mi',
    ]);
    expect(result.thinRows).toStrictEqual(result.rows.slice(3).map((_, index) => index + 3));
  });

  it('Q5: weather splits completed runs by rain class (rain n 4 is thin, drizzle separate) and days by rain in shift (Sat alone); the control is not possible yet', () => {
    // Arrange
    const byRainClass = `
      SELECT rain_class, COUNT(*) AS n,
             SUM(total_cents) * 60.0 / SUM(duration_min) AS active_cents_per_hr
      FROM runs WHERE ${COMPLETED} GROUP BY rain_class ORDER BY n DESC`;
    const byShiftRain = `
      SELECT CASE WHEN shift_rain_hours IS NULL THEN 'unknown'
                  WHEN shift_rain_hours > 0 THEN 'rain in shift'
                  ELSE 'no rain in shift' END AS shift_weather,
             COUNT(*) AS n_days, SUM(total_cents) * 60.0 / SUM(online_min) AS shift_cents_per_hr,
             group_concat(day_of_week, ',') AS days
      FROM days GROUP BY shift_weather`;
    const allRuns = `SELECT rain_class, COUNT(*) AS n FROM runs GROUP BY rain_class ORDER BY n DESC`;
    const rainyDays = `
      SELECT COUNT(DISTINCT earnings_date) AS n_rainy_days, COUNT(*) AS n
      FROM runs WHERE ${COMPLETED} AND rain_class = 'rain'`;

    // Act
    const classes = guarded(byRainClass);
    const shifts = guarded(byShiftRain);
    const every = guarded(allRuns);
    const rainy = guarded(rainyDays);

    // Assert: completed runs are dry 37, drizzle 7, rain 4 (over all 61 runs,
    // cancels included: 48 / 9 / 4); rain's 20908 cents / 185 min * 60 =
    // 6781 c/hr is thin and may not be called best
    expect(classes.rows.map((row) => [row.rain_class, row.n])).toStrictEqual([
      ['dry', 37],
      ['drizzle', 7],
      ['rain', 4],
    ]);
    expect(rowWhere(classes.rows, 'rain_class', 'rain').active_cents_per_hr).toBeCloseTo(
      6780.97,
      2,
    );
    expect(classes.thinRows).toStrictEqual([indexWhere(classes.rows, 'rain_class', 'rain')]);
    expect(classes.note).toMatch(NO_RANKING);
    expect(every.rows.map((row) => [row.rain_class, row.n])).toStrictEqual([
      ['dry', 48],
      ['drizzle', 9],
      ['rain', 4],
    ]);
    // Assert: Sat is the only shift with rain hours: 4198.2 c/hr against the
    // five dry shifts' 86680 cents / 2010 min * 60 = 2587.5 c/hr - one day,
    // thin, and uncontrolled for day/time/zone (the PRD's caution)
    expect(shifts.countColumn).toBe('n_days');
    const rainyShift = rowWhere(shifts.rows, 'shift_weather', 'rain in shift');
    expect(rainyShift).toMatchObject({ n_days: 1, days: 'Sat' });
    expect(rainyShift.shift_cents_per_hr).toBeCloseTo(pinnedValue(1, 0), 2);
    const dry = rowWhere(shifts.rows, 'shift_weather', 'no rain in shift');
    expect(dry).toMatchObject({ n_days: 5, days: 'Tue,Wed,Thu,Fri,Sun' });
    expect(dry.shift_cents_per_hr).toBeCloseTo(2587.46, 2);
    expect(shifts.rows.find((row) => row.shift_weather === 'unknown')).toBeUndefined();
    expect(shifts.thinRows).toStrictEqual([shifts.rows.indexOf(rainyShift)]);
    expect(Number(rainyShift.n_days)).toBeLessThan(MIN_DAYS_PER_SLICE);
    // Assert: the blocker itself - all four rain runs fall on ONE earnings day,
    // so no same-day/time/zone comparison exists yet
    expect(rainy.rows[0]).toMatchObject({ n_rainy_days: 1, n: 4 });
  });

  it('Q6: dead sessions are NOT captured (no session column); the proxy is the 4 gaps over 60 min, max 839, with their day, hour, zone, and weather', () => {
    // Arrange: the app merges a whole day into one trip list, so a session
    // boundary never reaches the store; a long gap is the only trace
    const longGaps = `
      SELECT run_id, earnings_date, day_of_week, start_hour, type, dropoff_zone, rain_class,
             gap_to_next_min
      FROM runs WHERE gap_to_next_min > ${String(BREAK_GAP_MIN)} ORDER BY gap_to_next_min DESC`;
    const lastRuns = `SELECT COUNT(*) AS n FROM runs WHERE gap_to_next_min IS NULL`;

    // Act
    const gaps = guarded(longGaps);
    const unknownGaps = guarded(lastRuns);
    const dayColumns = Object.keys(guarded('SELECT * FROM days LIMIT 1').rows[0] ?? {});
    const runColumns = Object.keys(guarded('SELECT * FROM runs LIMIT 1').rows[0] ?? {});

    // Assert: the limit, named
    expect(dayColumns.length).toBeGreaterThan(0);
    expect(dayColumns.filter((column) => /session/i.test(column))).toStrictEqual([]);
    expect(runColumns.filter((column) => /session/i.test(column))).toStrictEqual([]);
    expect(runColumns).toContain('gap_to_next_min');
    // Assert: the proxy - four gaps over an hour, one per day on Tue, Thu, Fri,
    // Sun; each day's last run has no gap (NULL, 6 of them), so > 60 never
    // sees a log-off at the end of a shift. Thu's is the 5:01 AM run's break
    // until the 7:38 PM shift: the app's 4 AM day holds both
    expect(gaps.countColumn).toBeNull();
    expect(
      gaps.rows.map((row) => [row.day_of_week, row.start_hour, row.gap_to_next_min]),
    ).toStrictEqual([
      ['Thu', 5, 839],
      ['Tue', 16, 138],
      ['Sun', 13, 88],
      ['Fri', 22, 73],
    ]);
    expect(gaps.rows[0]).toMatchObject({ run_id: 19, dropoff_zone: 'Elmhurst', rain_class: 'dry' });
    expect(gaps.rows.every((row) => row.rain_class !== null)).toBe(true);
    expect(unknownGaps.rows[0]?.n).toBe(6);
  });

  it('Q7: regret signature - completed runs below the median active $/hr or cents per mile, by type; Shop and pay lands below the $/hr median 12 of 16 times', () => {
    // Arrange: medians over the 48 completed runs in a CTE
    const sql = `
      WITH completed AS (SELECT * FROM runs WHERE ${COMPLETED}),
           med AS (SELECT median(total_cents * 60.0 / duration_min) AS cents_per_hr,
                          median(total_cents / miles) AS cents_per_mile,
                          median(total_cents) AS med_cents, median(miles) AS med_miles
                   FROM completed)
      SELECT type, COUNT(*) AS n,
             SUM(CASE WHEN total_cents * 60.0 / duration_min < med.cents_per_hr THEN 1 ELSE 0 END)
               AS below_median_hr,
             SUM(CASE WHEN total_cents / miles < med.cents_per_mile THEN 1 ELSE 0 END)
               AS below_median_mile,
             MAX(med.cents_per_hr) AS median_cents_per_hr, MAX(med.cents_per_mile) AS median_cents_per_mile,
             MAX(med.med_cents) AS median_cents, MAX(med.med_miles) AS median_miles
      FROM completed, med GROUP BY type ORDER BY n DESC, type`;

    // Act
    const result = guarded(sql);

    // Assert: medians of 48 values are the mean of the 24th and 25th sorted:
    // $/hr (2501.95 + 2638.42) / 2 = 2570.19; $/mi (292.02 + 303.92) / 2 =
    // 303.74 (the settled Fri Courier total moves the all-run median); payout 1925 cents; 6.83 miles
    const eats = rowWhere(result.rows, 'type', 'EATS Delivery');
    expect(eats.median_cents_per_hr).toBeCloseTo(2570.19, 2);
    expect(eats.median_cents_per_mile).toBeCloseTo(303.74, 2);
    expect(eats.median_cents).toBe(1925);
    expect(eats.median_miles).toBeCloseTo(6.83, 2);
    expect(eats).toMatchObject({ n: 28, below_median_hr: 10, below_median_mile: 14 });
    expect(rowWhere(result.rows, 'type', 'Shop and pay')).toMatchObject({
      n: 16,
      below_median_hr: 12,
      below_median_mile: 8,
    });
    expect(result.thinRows).toStrictEqual([2, 3, 4]);
    expect(
      result.rows.filter((_, index) => result.thinRows.includes(index)).map((row) => row.n),
    ).toStrictEqual([2, 1, 1]);
    expect(result.note).toMatch(NO_RANKING);
  });

  it('Q8: long trips list payout, duration, active $/hr, and the next-offer gap; repositioning time is NOT captured, gap_to_next_min is the proxy and is NULL for a last run', () => {
    // Arrange
    const sql = `
      SELECT run_id, day_of_week, start_time, type, miles, total_cents, duration_min,
             total_cents * 60.0 / duration_min AS active_cents_per_hr,
             total_cents / miles AS cents_per_mile, gap_to_next_min, dropoff_zone
      FROM runs WHERE ${COMPLETED} AND miles >= 15 ORDER BY miles DESC`;

    // Act
    const result = guarded(sql);
    const runColumns = Object.keys(guarded('SELECT * FROM runs LIMIT 1').rows[0] ?? {});

    // Assert: the 24.25-mile run paid 2506 cents over 73 min = 2059.7 c/hr,
    // 103.3 c/mi, and the next offer came 14 min later, in Brooklyn
    expect(result.rows).toHaveLength(5);
    expect(result.rows[0]).toMatchObject({
      run_id: 56,
      miles: 24.25,
      total_cents: 2506,
      duration_min: 73,
      gap_to_next_min: 14,
      dropoff_zone: 'Brooklyn',
    });
    expect(result.rows[0]?.active_cents_per_hr).toBeCloseTo(2059.73, 2);
    expect(result.rows[0]?.cents_per_mile).toBeCloseTo(103.34, 2);
    // Assert: the limit - no repositioning or return column exists; the 18.98-
    // mile run closed Fri, so its proxy is NULL (not 0, not known)
    expect(runColumns.filter((column) => /reposition|return/i.test(column))).toStrictEqual([]);
    expect(result.rows[1]).toMatchObject({ miles: 18.98, gap_to_next_min: null });
    expect(result.rows.filter((row) => row.gap_to_next_min === null)).toHaveLength(1);
  });

  it('Q9: shifts with similar online time (Thu 449, Fri 419, Sat 406) compare on dead time, runs, total, and rain; each is one day, so all thin', () => {
    // Arrange
    const sql = `
      SELECT date, day_of_week, COUNT(*) AS n_days, SUM(online_min) AS online_min,
             SUM(dead_min) AS dead_min, SUM(completed_runs) AS completed_runs,
             SUM(total_cents) AS total_cents,
             SUM(total_cents) * 60.0 / SUM(online_min) AS shift_cents_per_hr,
             SUM(shift_rain_hours) AS shift_rain_hours
      FROM days WHERE online_min BETWEEN 400 AND 460
      GROUP BY date ORDER BY shift_cents_per_hr DESC`;

    // Act
    const result = guarded(sql);

    // Assert: the same ~7 online hours gave Sat 28408 cents with 12 dead min
    // and 3 rain hours, Thu 17160 with 40 dead, Fri 15387 with 52 dead
    expect(result.countColumn).toBe('n_days');
    expect(
      result.rows.map((row) => [
        row.day_of_week,
        row.online_min,
        row.dead_min,
        row.completed_runs,
        row.total_cents,
        row.shift_rain_hours,
      ]),
    ).toStrictEqual([
      ['Sat', 406, 12, 7, 28408, 3],
      ['Thu', 449, 40, 10, 17160, 0],
      ['Fri', 419, 52, 9, 15387, 0],
    ]);
    expect(result.rows[0]?.shift_cents_per_hr).toBeCloseTo(pinnedValue(1, 0), 2);
    expect(result.rows.every((row) => row.n_days === 1)).toBe(true);
    expect(result.thinRows).toStrictEqual([0, 1, 2]);
    expect(result.note).toMatch(NO_RANKING);
  });

  it('Q10: a change to try carries evidence for and against it - "prefer EATS" has thick support on three weekdays only, "avoid Shop and pay" has no thick day at all', () => {
    // Arrange: the slice a falsifiable change is tried on next week, type by
    // weekday, with its size and rate so thick and thin support are visible
    const sql = `
      SELECT type, day_of_week, COUNT(*) AS n,
             SUM(total_cents) * 60.0 / SUM(duration_min) AS active_cents_per_hr
      FROM runs WHERE ${COMPLETED} AND type IN ('EATS Delivery', 'Shop and pay')
      GROUP BY type, day_of_week ORDER BY type, n DESC, day_of_week`;

    // Act
    const result = guarded(sql);

    // Assert: the thick slices are EATS on Sun (8), Fri (5), and Wed (5); every
    // Shop and pay weekday is thin (Thu's 4 is its largest), so the change stays
    // a candidate with the evidence against it named, never a ranking
    const thick = result.rows.filter((_, index) => !result.thinRows.includes(index));
    expect(thick.map((row) => [row.type, row.day_of_week, row.n])).toStrictEqual([
      ['EATS Delivery', 'Sun', 8],
      ['EATS Delivery', 'Fri', 5],
      ['EATS Delivery', 'Wed', 5],
    ]);
    const shopAndPay = result.rows.filter((row) => row.type === 'Shop and pay');
    expect(shopAndPay.length).toBeGreaterThan(0);
    expect(shopAndPay.every((row) => result.thinRows.includes(result.rows.indexOf(row)))).toBe(
      true,
    );
    expect(Math.max(...shopAndPay.map((row) => Number(row.n)))).toBe(4);
    expect(result.note).toMatch(NO_RANKING);
    expect(result.note).toContain(String(MIN_RUNS_PER_SLICE));
    expect(result.rows.reduce((sum, row) => sum + Number(row.n), 0)).toBe(28 + 16);
  });
});
