// How far one figure is from another, as the summary says it: a size and a
// direction. One reading for the numbers report ("down 6%") and for the
// fact sheet the model is handed, so the two can never word a change two
// ways.

export type Direction = 'up' | 'down' | 'level';

export interface Change {
  /** The size of the change in percent of `before`, unrounded, never
   * negative. */
  readonly percent: number;
  /** Level when the size rounds to no percent. The size is rounded, then
   * the direction named, so a rise and a fall of the same size read alike. */
  readonly direction: Direction;
}

export interface Difference {
  /** The size of the difference in whole units, never negative. */
  readonly size: number;
  readonly direction: Direction;
}

const PERCENT = 100;

function directionOf(week: number, before: number, size: number): Direction {
  if (Math.round(size) === 0) return 'level';
  return week > before ? 'up' : 'down';
}

/** The week against what it is held to; null when there is nothing to
 * hold it to (no usual, or a usual of zero). */
export function changeOf(week: number | null, before: number | null): Change | null {
  if (week === null || before === null || before <= 0) return null;
  const percent = (Math.abs(week - before) / before) * PERCENT;
  return { percent, direction: directionOf(week, before, percent) };
}

/** A difference in whole units (minutes), with its direction. */
export function differenceOf(week: number, before: number): Difference {
  const size = Math.abs(Math.round(week) - Math.round(before));
  return { size, direction: directionOf(week, before, size) };
}
