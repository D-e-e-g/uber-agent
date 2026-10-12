import path from 'node:path';
import { assertOutsideGoldenDir } from '../paths.js';
import { loadMinutes, mergeMinutes, MINUTES_FILE, saveMinutes } from '../store/minutes.js';

// The set-day-minutes command (D7): the driver types the two daily figures
// the app shows and the site does not serve, about twelve numbers a week.
// Replace by date, so a retyped day simply overwrites. No key, no network.
// golden/ is refused like every write path (the screenshot ground truth);
// golden-web/ is not: that fixture is built by this very command in PR 3,
// the way fetch-weather --data golden built golden/weather.csv.

export interface SetDayMinutesOptions {
  dataDir: string;
  date: string;
  onlineMin: number;
  activeMin: number;
}

export interface SetDayMinutesResult {
  report: string;
}

export async function setDayMinutes(options: SetDayMinutesOptions): Promise<SetDayMinutesResult> {
  const dataRoot = path.resolve(options.dataDir);
  assertOutsideGoldenDir(dataRoot, 'type minutes');
  // cli.ts refused a bad date or count by name already; the store refuses
  // the row again at write time for any other caller.
  const row = { date: options.date, onlineMin: options.onlineMin, activeMin: options.activeMin };
  const existing = await loadMinutes(dataRoot);
  await saveMinutes(dataRoot, mergeMinutes(existing, row));
  return {
    report:
      `Stored ${row.date}: ${String(row.onlineMin)} online min, ${String(row.activeMin)} active min -> ` +
      path.join(dataRoot, MINUTES_FILE),
  };
}
