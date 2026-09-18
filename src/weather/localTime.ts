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

const MS_PER_SECOND = 1000;
const DAY_OF_ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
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
    hourCycle: 'h23',
  });
  formatterByZone.set(timeZone, formatter);
  return formatter;
}

/** Resolve a UTC epoch (seconds) to the local date and 0-23 hour in `timeZone`.
 * A repeated fall-back hour resolves to the same address twice; a spring-forward
 * hour never appears - callers own what that means for them. */
export function localDateHourOf(epochSeconds: number, timeZone: string): LocalDateHour {
  const parts = formatterFor(timeZone).formatToParts(new Date(epochSeconds * MS_PER_SECOND));
  const valueOf = (type: Intl.DateTimeFormatPartTypes): string => {
    const part = parts.find((candidate) => candidate.type === type);
    if (part === undefined) {
      throw new Error(`Intl.DateTimeFormat produced no ${type} for ${timeZone}`);
    }
    return part.value;
  };
  return {
    date: `${valueOf('year')}-${valueOf('month')}-${valueOf('day')}`,
    hour: Number(valueOf('hour')),
  };
}

/** `date` moved by `days` calendar days (negative moves back), as YYYY-MM-DD.
 * Pure calendar arithmetic - no timezone is involved in shifting a date. */
export function shiftIsoDate(date: string, days: number): string {
  const match = DAY_OF_ISO_DATE.exec(date);
  if (match === null) {
    throw new Error(`not an ISO date: ${date}`);
  }
  const [, year, month, day] = match;
  const shifted = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day) + days));
  return shifted.toISOString().slice(0, ISO_DATE_LENGTH);
}
