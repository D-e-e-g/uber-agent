import { describeZodIssues, IsoDateSchema } from '../schemas.js';

// Calendar arithmetic on the market's local clock. Open-Meteo applies ONE UTC
// offset to a whole response - the offset of the moment you ask, not of the
// dates you ask for (a January range fetched in September comes back labeled
// GMT-4, with a phantom 02:00 on the spring-forward day) - so the client asks
// for plain epochs and resolves each hour to local time here, DST included.

/** A local calendar hour: the (date, hour) address weather.csv rows use. */
export interface LocalDateHour {
  date: string;
  hour: number;
}

/** A local clock reading to the minute, for the web rows' day and label. */
export interface LocalDateClock extends LocalDateHour {
  minute: number;
}

const MS_PER_SECOND = 1000;
const MS_PER_DAY = 86_400_000;
const ISO_DATE_LENGTH = 'YYYY-MM-DD'.length;

const formatterByZone = new Map<string, Intl.DateTimeFormat>();

// `hourCycle: 'h23'` (not `hour12: false`) - the latter renders midnight as
// "24" in some ICU builds.
function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const cached = formatterByZone.get(timeZone);
  if (cached !== undefined) return cached;
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  formatterByZone.set(timeZone, formatter);
  return formatter;
}

/** Resolve a UTC epoch (seconds) to the local date, 0-23 hour and minute in
 * `timeZone`. A repeated fall-back hour resolves to the same reading twice; a
 * spring-forward hour never appears - callers own what that means for them. */
export function localDateClockOf(epochSeconds: number, timeZone: string): LocalDateClock {
  const parts = formatterFor(timeZone).formatToParts(new Date(epochSeconds * MS_PER_SECOND));
  const partValue = (type: Intl.DateTimeFormatPartTypes): string => {
    const part = parts.find((candidate) => candidate.type === type);
    if (part === undefined) {
      throw new Error(`Intl.DateTimeFormat produced no ${type} for ${timeZone}`);
    }
    return part.value;
  };
  return {
    date: `${partValue('year')}-${partValue('month')}-${partValue('day')}`,
    hour: Number(partValue('hour')),
    minute: Number(partValue('minute')),
  };
}

/** The (date, hour) address of an epoch: the weather store's resolution. */
export function localDateHourOf(epochSeconds: number, timeZone: string): LocalDateHour {
  const { date, hour } = localDateClockOf(epochSeconds, timeZone);
  return { date, hour };
}

/** `date` moved by `days` calendar days (negative moves back), as YYYY-MM-DD.
 * Pure calendar arithmetic on UTC midnights - no timezone, so no DST. */
export function shiftIsoDate(date: string, days: number): string {
  const result = IsoDateSchema.safeParse(date);
  if (!result.success) {
    throw new Error(`cannot shift ${date}: ${describeZodIssues(result.error)}`);
  }
  const shifted = new Date(Date.parse(`${result.data}T00:00:00Z`) + days * MS_PER_DAY);
  return shifted.toISOString().slice(0, ISO_DATE_LENGTH);
}
