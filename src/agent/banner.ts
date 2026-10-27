import type { Dataset } from './dataset.js';
import { countUnreadableDropoffs, unverifiedZonesOf } from './zoneLabels.js';

// The startup banner of a chat session: what the agent is looking at, one
// fact per line, so the driver sees the sample before the first question
// (plan Task 9, acceptance "honest zone labelling": the count of dropoffs
// with no readable zone is shown at chat start).

export interface BannerInput {
  readonly labels: readonly string[];
  readonly dataset: Dataset;
}

/** The earnings dates the dataset covers: every day summary's date and
 * every run's earnings date, as one set. */
function workedDatesOf(dataset: Dataset): readonly string[] {
  const dates = [
    ...dataset.days.map((day) => day.date),
    ...dataset.runs.map((run) => run.earnings_date),
  ];
  return [...new Set(dates)].sort();
}

function workedDaysLine(dataset: Dataset): string {
  const dates = workedDatesOf(dataset);
  const first = dates[0];
  const last = dates[dates.length - 1];
  const span = first === undefined || last === undefined ? 'no days' : `${first} to ${last}`;
  return `Worked days: ${String(dates.length)}, ${span}`;
}

export function buildBanner(input: BannerInput): string {
  const { labels, dataset } = input;
  const runs = dataset.runs;
  const completed = runs.filter((run) => run.status === 'completed').length;
  const zones = new Set(runs.map((run) => run.dropoff_zone).filter((zone) => zone !== null));
  const zoneless = runs.filter((run) => run.dropoff_zone === null).length;
  const unreadable = countUnreadableDropoffs(runs.map((run) => run.dropoff_address));
  const unverified = unverifiedZonesOf(runs.map((run) => run.dropoff_address));
  const withoutWeather = runs.filter((run) => run.rain_class === null).length;
  return [
    `Loaded: ${labels.join(', ')}`,
    `Runs: ${String(runs.length)} (${String(completed)} completed, ${String(runs.length - completed)} cancels)`,
    workedDaysLine(dataset),
    `Weeks: ${String(dataset.weeks.length)}`,
    `Zones: ${String(zones.size)} distinct; ${String(zoneless)} runs with no dropoff zone (the app printed Unknown, or the address could not be read)`,
    `Unreadable dropoff addresses: ${String(unreadable)} (not Unknown, yet no zone read: an address shape the reader has not seen)`,
    `Unverified dropoff zones: ${String(unverified.length)} (a locality never seen before, reported but never recommended; add it to KNOWN_NEIGHBORHOODS once checked)${unverified.length === 0 ? '' : `: ${unverified.join(', ')}`}`,
    `Weather: ${String(withoutWeather)} runs without weather`,
  ].join('\n');
}
