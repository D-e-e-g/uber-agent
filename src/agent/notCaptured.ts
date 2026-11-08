// The measurements the app never gave us, as one declared list (his order
// of 2026-10-27, part 3 (c), after Kun: grade on fields, never on prose).
// The system prompt's not-captured paragraph, the glossary's not-in-data
// entry and the trust check all read this list; the answer names one
// measurement by its id in the `missing` field, and the grader checks
// membership. No regex guesses at the model's wording any more.
//
// Vocabulary
// - measurement: one thing the driver may ask for that no stored row
//   holds, named in his words.
// - id: the short code the model writes in `missing`; the one spelling.
// - why: what the data holds instead, so the model can say so.
// - proxy: what may stand in for it, named as a proxy, never as the
//   answer; null when nothing stands in.
// - words: his words that point at the measurement, for the glossary.

export interface NotCapturedMeasurement {
  readonly id: string;
  /** His words for it, as the chat prints it. */
  readonly name: string;
  /** What the data holds instead. */
  readonly why: string;
  /** What may be named as a proxy, or null. */
  readonly proxy: string | null;
  /** His words that point at it, for the glossary. */
  readonly words: readonly string[];
}

export const NOT_CAPTURED = [
  {
    id: 'online-time-per-slice',
    name: 'online time per hour, window, zone or trip type',
    why: 'the app reports online time per day only (day_rates), so pay for each hour online exists at day grain alone; this is missing only when the question says "online" (or real shift $/hr) for a slice, the first of the per-hour routes; a per-hour question that names a trip type, zone, band or window without that word takes the second route, pay per hour on a trip (per_hr_on_trip), answered from the trips',
    proxy: 'pay for each hour on a trip (the per_hr_on_trip measure) for that slice',
    words: [
      'online time per hour',
      'online time per zone',
      'per hour online by type',
      'per hour online in a window',
      'real shift $/hr for a slice',
    ],
  },
  {
    id: 'surge-split',
    name: 'the surge or base split of a payout',
    why: 'a payout is stored as one total with its tip and promotions; promotions are not surge',
    proxy: null,
    words: ['surge', 'boost', 'base vs surge', 'base fare', 'base pay'],
  },
  {
    id: 'routes',
    name: 'GPS traces and routes',
    why: 'only the pickup and dropoff addresses and the miles are stored',
    proxy: null,
    words: ['route', 'GPS', 'where I drove'],
  },
  {
    id: 'declined-offers',
    name: 'offers declined',
    why: 'the app lists only the trips taken, so what was skipped and why is not stored',
    proxy: null,
    words: ['declined offers', 'offers I skipped', 'what I turned down'],
  },
  {
    id: 'sessions',
    name: 'session boundaries within a day',
    why: 'when he logged on and off, how many sessions a day had and which of them earned nothing are not stored: the app merges a whole day into one list; dead_min per day is real, but where it fell is not',
    proxy:
      'wait_min (the waits view) for dead time between runs; a zero-run day or a cancel for a day that earned nothing',
    words: ['log on', 'log off', 'sessions', 'dead sessions', 'when I went online'],
  },
  {
    id: 'repositioning',
    name: 'the drive back toward a busy area after a dropoff',
    why: 'repositioning and return time are not stored; the wait for the next offer after a dropoff IS stored, as wait_min under the wait rule, so where he waits longest is answerable',
    proxy: 'the waits view, for the wait after a dropoff',
    words: ['repositioning', 'drive back', 'return time', 'heading back'],
  },
] as const satisfies readonly NotCapturedMeasurement[];

export type NotCapturedId = (typeof NOT_CAPTURED)[number]['id'];

/** The ids in list order, the one enum the answer tool's `missing` field
 * takes. */
export const NOT_CAPTURED_IDS: readonly NotCapturedId[] = NOT_CAPTURED.map(
  (measurement) => measurement.id,
);

export function notCapturedOf(id: NotCapturedId): NotCapturedMeasurement {
  const found = NOT_CAPTURED.find((measurement) => measurement.id === id);
  if (found === undefined) throw new Error(`not a never-captured measurement: ${id}`);
  return found;
}

function measurementLineOf(measurement: NotCapturedMeasurement): string {
  const proxy = measurement.proxy === null ? 'none' : measurement.proxy;
  return `- ${measurement.id}: ${measurement.name}. Not stored: ${measurement.why}. Proxy: ${proxy}.`;
}

/** The system prompt's not-captured section, generated from the list: one
 * line per measurement with its id, then the rule for answering one. */
export function notCapturedTextOf(measurements: readonly NotCapturedMeasurement[]): string {
  return [
    'Not captured, so never claim it; the answer names one by setting missing to its id:',
    ...measurements.map(measurementLineOf),
    'When the question asks for one of these measurements, set missing to its id (the trust word then reads not-in-data); the answer says first that it was never captured, naming it in his words. A proxy may follow, named as a proxy, but never stands in for the measurement as if it answered the question. Not-in-data is about the question asked, so with a proxy the sample says what the proxy rests on ("online time per type was never captured; the proxy rests on N Shop and pay trips", N being your cited count cell), never a bare count that reads as if the question were answered. Every other answer leaves missing null.',
  ].join('\n');
}
