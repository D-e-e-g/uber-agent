// The app's earnings day: it starts at 4 AM on the market clock (D10, settled
// by the web spike's timestamps: 60 of 61 golden rows date this way, and the
// four Thu Jun 4 runs at 4:24-5:01 AM are that day's FIRST runs, not the
// prior evening's spillover). One constant, read by every rule that orders
// or dates a row: the screenshot path's assembly, the store's run sort, the
// weather join and the read model (this file), and the web normalizer's
// earnings-date rule (normalize.ts). Clock times before the boundary sort
// AFTER the evening rows and fall on the next calendar date.

export const MINUTES_PER_HOUR = 60;
export const DAY_START_MIN = 4 * MINUTES_PER_HOUR;
export const MINUTES_PER_DAY = 24 * MINUTES_PER_HOUR;
const HOURS_ON_A_CLOCK = 12;

/** "4:18 PM" -> minutes since midnight (978); "12:05 AM" -> 5. */
export function clockTimeToMinutes(timeLabel: string): number {
  const [clock = '', meridiem = ''] = timeLabel.split(' ');
  const [hourText = '0', minuteText = '0'] = clock.split(':');
  const hour = Number(hourText) % HOURS_ON_A_CLOCK;
  return (
    (meridiem === 'PM' ? hour + HOURS_ON_A_CLOCK : hour) * MINUTES_PER_HOUR + Number(minuteText)
  );
}

/** Sort key within one earnings day: the small hours before the boundary
 * follow the evening (3:59 AM -> 1679, 4:00 AM -> 240). */
export function daySortMinutes(timeLabel: string): number {
  const minutes = clockTimeToMinutes(timeLabel);
  return minutes < DAY_START_MIN ? minutes + MINUTES_PER_DAY : minutes;
}
