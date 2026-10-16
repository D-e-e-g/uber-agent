// The wait after a run (his question of 2026-10-16, slot 8): how long a
// dropoff left him waiting for the next run, read from gap_to_next_min.
// Two things would inflate it and are kept out by rule, so a long wait
// means a slow area and nothing else:
// - a day's last run has no next run (gap_to_next_min IS NULL): the end of
//   the shift, never a wait;
// - a gap over BREAK_GAP_MIN is a break or a pause between stints, not time
//   spent waiting for an offer: left out and counted, never averaged in.
// A stacked next run (a negative gap) is a wait of zero.
// One declaration, read by the system prompt, the reference templates and
// the tests, so the rule the model is told is the rule the pins use.

/** Minutes above which a gap is a break, not a wait. */
export const BREAK_GAP_MIN = 60;

/** The wait after a run in minutes, for a row that is a wait. */
export const WAIT_MIN_SQL = 'MAX(gap_to_next_min, 0)';

/** The rows that are waits: a next run exists and the gap is not a break. */
export const WAIT_ROWS_SQL = `gap_to_next_min IS NOT NULL AND gap_to_next_min <= ${String(BREAK_GAP_MIN)}`;
