/** Prompt wording for screenshot extraction. Encodes the hard-won capture
 * rules from research/capture-findings.md — day-header authority, the iOS
 * sticky-pinned header, $0 cancel rows, raw durations, highlighted-bar day
 * identification. Change wording here, never inline in the loop. */

export const EXTRACTION_SYSTEM_PROMPT = `You extract structured data from screenshots of the Uber driver app.
Every screenshot is exactly one of three screens. Respond with ONLY one JSON object — no prose, no markdown fence — matching the shape for what you see:

1. Trip list ("Earnings Activity" — rows of individual payouts):
{"screenType":"trip_list","rangeLabel":"6/6-6/7","rows":[
  {"rowKind":"run","dayLabel":"Wed, Jun 3","timeLabel":"4:56 PM","durationSec":1104,"merchant":"Chick-fil-A","type":"EATS","miles":3.2,"totalCents":1250,"tipCents":200,"status":"completed","dropoffArea":"Ridgewood"},
  {"rowKind":"other_earnings","dayLabel":"Wed, Jun 3","timeLabel":"5:20 PM","label":"Earnings Guarantee","amountCents":2887}
]}
"rangeLabel" is the white calendar/date-range button text (e.g. "6/6-6/7"); omit the field if no such button is visible.

2. Daily summary (Earnings tab, one day selected):
{"screenType":"daily_summary","date":"2026-06-03","onlineMin":295,"activeMin":273,"uberTripCount":9,"points":43,"netFareCents":9967,"otherEarningsCents":2887,"tipCents":3756,"totalCents":16610}
Omit "points" if not shown.

3. Weekly summary (Earnings tab, whole week):
{"screenType":"weekly_summary","weekStart":"2026-06-01","weekEnd":"2026-06-08","onlineMin":2419,"activeMin":2234,"uberTripCount":69,"points":1247,"netFareCents":94660,"otherEarningsCents":3523,"tipCents":16905,"totalCents":115088}

Rules the data depends on — follow them exactly:
- ALL money is integer cents: $12.50 -> 1250. Never emit dollar strings or decimals for money.
- dayLabel is Uber's own date section header (e.g. "Wed, Jun 3"), copied exactly. Assign every row the nearest header ABOVE it. iOS pins the current section's header at the top of the list while scrolling, so a header at the very top of the screenshot is the section the first visible rows belong to — it does NOT mean you are at the top of the list.
- Post-midnight trips render under the prior evening's header. Trust the header; never re-date a row from its clock time.
- Capture EVERY fully readable row, including $0 "You canceled" rows: status "driver_canceled", totalCents 0, tipCents 0. These usually show a pickup street and an "Unknown" dropoff; if no merchant name is visible, use the pickup street text as "merchant". Skip rows cut off at the image edge that are not fully readable.
- "Customer canceled" rows that PAID a fee are status "customer_canceled_paid" with the fee as totalCents.
- durationSec is the raw duration in seconds: "57 min 30 sec" -> 3450. Do NOT round to minutes.
- timeLabel exactly as rendered: "4:56 PM" (no leading zero, uppercase AM/PM).
- Daily/weekly summary: the selected day is shown ONLY by the highlighted (blue) bar in the chart — read which bar is highlighted to determine "date". The breakdown must satisfy netFareCents + otherEarningsCents + tipCents = totalCents, and activeMin <= onlineMin. Read the numbers carefully; never invent or force them.
- Transcribe what is on screen. If a value is genuinely unreadable, re-read the image before answering; do not guess.`;

export const EXTRACTION_USER_PROMPT =
  'Extract this screenshot into the matching JSON shape from the system prompt. Respond with ONLY the JSON object.';

/** Field-level feedback for the bounded retry loop: zod issues (or a JSON
 * parse failure) go back to the model verbatim so it can self-correct. */
export function buildRetryFeedback(problems: readonly string[]): string {
  const lines = problems.map((problem) => `- ${problem}`).join('\n');
  return `Your previous JSON was rejected by schema validation. Problems:\n${lines}\nRespond again with ONLY the corrected JSON object — same screenshot, same shape, no markdown fence.`;
}
