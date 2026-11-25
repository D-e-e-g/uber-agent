import { DAY_START_MIN, MINUTES_PER_HOUR } from '../dayBoundary.js';
import { parseDollarsToCents } from '../money.js';
import { IsoDateSchema } from '../schemas.js';
import { shiftIsoDate } from '../weather/localTime.js';
import { AMOUNT_TOKEN, normalizeStatementLine } from './statement.js';

// Which week a statement's late money was earned in. The statement's
// breakdown "from previous weeks" gives the money by part but names no
// week; its Transactions ledger does, row by row: beside the day a row was
// processed it prints the event's own date and time, and an event before
// the statement's Monday 4 AM belongs to an earlier week.
//
//   Mon, Jan 19 Tip $5.00 $5.00
//   5 : 04 AM Jan 19 3 : 36 AM $5.00        <- event Jan 19 3:36 AM
//
// A long event name pushes the event date onto a line of its own. Anything
// this reader cannot place (a late row with no event date or a negative
// amount, late rows of two weeks) names no week: the caller then takes no
// late money in, which is the safe side.

const DAYS_PER_WEEK = 7;
const LEDGER_HEADING = 'Transactions';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH = `(?:${MONTHS.join('|')})`;
/** A ledger row opens on the day it was processed: "Mon, Jan 19 Tip $5.00 $5.00". */
const ROW_START_PATTERN = new RegExp(`^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), ${MONTH} \\d{1,2} (.+)$`);
/** An event's own date and time: "Jan 19 3 : 36 AM". */
const EVENT_PATTERN = new RegExp(`(${MONTH}) (\\d{1,2}) (\\d{1,2}) ?: ?(\\d{2}) (AM|PM)`);
const FIRST_AMOUNT_PATTERN = new RegExp(AMOUNT_TOKEN);
const HOURS_ON_A_CLOCK = 12;
const MS_PER_DAY = 86_400_000;

/** The late money a statement's ledger shows, and the week it was earned in. */
export interface LateEvents {
  /** The Monday of the week every late event falls in. */
  readonly week: string;
  /** The Your earnings amounts of those events, summed. */
  readonly cents: number;
}

interface LedgerRow {
  /** The row's first amount, its Your earnings column; null when none is printed. */
  readonly cents: number | null;
  /** The earnings day of the event (the 4 AM day); null when no event date was read. */
  readonly earningsDay: string | null;
}

/** The earnings day of an event printed without its year, on a statement
 * whose week starts `paidWeekStart`: the year that does not put it after
 * that week, then the 4 AM day rule. */
function earningsDayOf(match: RegExpExecArray, paidWeekStart: string): string | null {
  const [, month, day, hour, minute, half] = match;
  const monthNumber = MONTHS.indexOf(month ?? '') + 1;
  const year = Number(paidWeekStart.slice(0, 'YYYY'.length));
  const dateIn = (ofYear: number): string =>
    `${String(ofYear)}-${String(monthNumber).padStart(2, '0')}-${(day ?? '').padStart(2, '0')}`;
  const weekEnd = shiftIsoDate(paidWeekStart, DAYS_PER_WEEK);
  const date = IsoDateSchema.safeParse(dateIn(year) > weekEnd ? dateIn(year - 1) : dateIn(year));
  if (!date.success) return null;
  const clockHour = (Number(hour) % HOURS_ON_A_CLOCK) + (half === 'PM' ? HOURS_ON_A_CLOCK : 0);
  const minutes = clockHour * MINUTES_PER_HOUR + Number(minute);
  return minutes < DAY_START_MIN ? shiftIsoDate(date.data, -1) : date.data;
}

/** "-$453.50" is a payout or money taken back: negative cents. */
function signedCents(amount: string): number {
  return amount.startsWith('-')
    ? -parseDollarsToCents(amount.slice(1))
    : parseDollarsToCents(amount);
}

/** The ledger's rows: each opening line with the lines under it, up to the
 * next row. */
function ledgerRowsOf(lines: readonly string[], paidWeekStart: string): LedgerRow[] {
  const normalized = lines.map(normalizeStatementLine);
  const ledger = normalized.slice(normalized.indexOf(LEDGER_HEADING) + 1);
  const starts = ledger.flatMap((line, index) => (ROW_START_PATTERN.test(line) ? [index] : []));
  return starts.map((start, position) => {
    const opening = ROW_START_PATTERN.exec(ledger[start] ?? '')?.[1] ?? '';
    const amount = FIRST_AMOUNT_PATTERN.exec(opening)?.[0];
    const event = ledger
      .slice(start + 1, starts[position + 1])
      .map((line) => EVENT_PATTERN.exec(line))
      .find((match) => match !== null);
    return {
      cents: amount === undefined ? null : signedCents(amount),
      earningsDay:
        event === undefined || event === null ? null : earningsDayOf(event, paidWeekStart),
    };
  });
}

function weekOf(earningsDay: string, paidWeekStart: string): string {
  const daysBack = (Date.parse(paidWeekStart) - Date.parse(earningsDay)) / MS_PER_DAY;
  return shiftIsoDate(paidWeekStart, -DAYS_PER_WEEK * Math.ceil(daysBack / DAYS_PER_WEEK));
}

/** The week the statement's late events were earned in, with their money;
 * null when the ledger shows none, or none this reader can place in one
 * week. `lines` are the statement's text lines, `paidWeekStart` its Monday. */
export function lateEventsOf(lines: readonly string[], paidWeekStart: string): LateEvents | null {
  if (!lines.map(normalizeStatementLine).includes(LEDGER_HEADING)) return null;
  const rows = ledgerRowsOf(lines, paidWeekStart);
  if (rows.some((row) => row.earningsDay === null)) return null;
  const late = rows.flatMap(({ cents, earningsDay }) =>
    earningsDay !== null && earningsDay < paidWeekStart ? [{ cents, earningsDay }] : [],
  );
  const weeks = new Set(late.map((row) => weekOf(row.earningsDay, paidWeekStart)));
  const [week] = weeks;
  if (week === undefined || weeks.size !== 1) return null;
  if (late.some((row) => row.cents === null || row.cents < 0)) return null;
  return { week, cents: late.reduce((sum, row) => sum + (row.cents ?? 0), 0) };
}
