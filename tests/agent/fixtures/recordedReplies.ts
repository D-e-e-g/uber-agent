/** Replies the model wrote on the fifth snapshot pass (2026-10-19) and the
 * Q8-alone run, when the protocol asked for a JSON envelope in text: the
 * model's native tool markup, with filler between two invokes, a markup
 * call to a tool that does not exist, and a prose answer with markdown.
 * The SQL is the model's; no row of the driver's data is in them. They are
 * the replay gate in miniature: recorded replies, current code, no
 * provider. Under the tool protocol every one of them is a text reply, and
 * a text reply is one rejection. */
export const RECORDED_TEXT_REPLIES: readonly { readonly name: string; readonly text: string }[] = [
  {
    name: 'Q2: an invoke of the query tool, the whole reply',
    text: '<invoke name="query">\n<parameter name="sql">SELECT (start_hour/3)*3 AS window_start, COUNT(*) AS n, SUM(total_cents)*60.0/SUM(duration_min) AS active_per_hr, COUNT(DISTINCT earnings_date) AS n_days FROM runs WHERE status=\'completed\' AND duration_min>0 GROUP BY window_start</parameter>\n</invoke>\n',
  },
  {
    name: 'Q4: an invoke of a tool named x with no body',
    text: '<invoke name="x">\n</invoke>\n',
  },
  {
    name: 'Q7: an invoke of a tool named tool',
    text: "\n<invoke name=\"tool\">\n<parameter name=\"sql\">SELECT rain_class, CASE WHEN start_hour BETWEEN 11 AND 14 THEN 'lunch' WHEN start_hour BETWEEN 17 AND 21 THEN 'dinner' ELSE 'other' END AS win, COUNT(*) AS n, SUM(total_cents)*60.0/SUM(duration_min) AS active_cents_per_hr FROM runs WHERE status='completed' AND duration_min>0 GROUP BY rain_class, win</parameter>\n</invoke>",
  },
  {
    name: 'Q8: two invokes with filler between them',
    text: '<invoke name="query">\n<parameter name="sql">SELECT dropoff_zone, zone_quality, COUNT(*) AS n, ROUND(AVG(MAX(gap_to_next_min,0)),1) AS avg_wait FROM runs WHERE 0</parameter>\n</invoke>\nipsum\n\n\n<invoke name="query">\n<parameter name="sql">SELECT dropoff_zone, zone_quality, COUNT(*) AS n FROM runs WHERE status=\'completed\' GROUP BY dropoff_zone</parameter>\n</invoke>',
  },
  {
    name: 'Q8: an invoke followed by an empty json fence',
    text: "\n<invoke name=\"query\">\n<parameter name=\"sql\">SELECT CASE WHEN gap_to_next_min IS NULL THEN 'last run of day' WHEN gap_to_next_min>60 THEN 'break over 60' ELSE 'kept' END AS grp, COUNT(*) AS n FROM runs WHERE status='completed' GROUP BY grp</parameter>\n</invoke>\n```json\n```",
  },
  {
    name: 'Q11: an invoke followed by a stray word',
    text: '\n<invoke name="query">\n<parameter name="sql">SELECT COUNT(*) AS n_days, SUM(CASE WHEN completed_runs = 0 THEN 1 ELSE 0 END) AS zero_run_days FROM days</parameter>\n</invoke>\n_output',
  },
  {
    name: 'Q8 alone: an invoke with a dummy WHERE 0, filler, a second invoke',
    text: '<invoke name="query">\n<parameter name="sql">SELECT dropoff_zone, COUNT(*) AS n FROM runs WHERE 0</parameter>\n</invoke>\nipse\n\n\n<invoke name="query">\n<parameter name="sql">SELECT dropoff_zone, COUNT(*) AS n FROM runs WHERE status=\'completed\' GROUP BY dropoff_zone</parameter>\n</invoke>',
  },
  {
    name: 'Q1: a prose answer with markdown and a JSON object after it',
    text: 'Wednesday is the best of the days with enough data. **Trust: thin.**\n\n{"action":"answer","answer":"Wednesday is the best of the days with enough data.","sampleSize":"5 days","trust":"thin","caveats":[],"evidence":["q1"],"ranked":[]}',
  },
];
