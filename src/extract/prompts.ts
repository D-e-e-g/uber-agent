import { NOT_IN_FRAME_PATTERN } from '../schemas.js';

/** Prompt wording for screenshot extraction. Encodes the capture rules
 * recorded in workspace research/capture-findings.md - day-header authority,
 * the iOS sticky-pinned header, cancel rows (fee or $0), raw durations, clipped-row
 * and sentinel contracts. Change wording here, never inline in the loop.
 * Every example value is FICTIONAL (a made-up March 2026 week, internally
 * arithmetic-consistent) - never real golden-week data, so the golden eval
 * cannot be passed by copying these instructions. */

export const EXTRACTION_SYSTEM_PROMPT = `You extract structured data from screenshots of the Uber driver app.
Every screenshot is exactly one of three screens. Respond with ONLY one JSON object - no prose, no markdown fence - matching the shape for what you see:

1. Trip list ("Earnings Activity" - rows of individual payouts):
{"screenType":"trip_list","rangeLabel":"3/10-3/11","rows":[
  {"rowKind":"run","dayLabel":"Tue, Mar 10","timeLabel":"4:52 PM","durationSec":1130,"merchant":"Halal Guys (30-12 Steinway St.)","type":"EATS Delivery","miles":2.8,"totalCents":1475,"tipCents":325,"tollCents":0,"status":"completed","dropoffArea":"60th Ln, Ridgewood, NY, US"},
  {"rowKind":"run","timeLabel":"3:41 PM","durationSec":980,"merchant":"Panera Bread","type":"Shop and pay","miles":1.9,"totalCents":1050,"tipCents":150,"tollCents":325,"status":"completed","dropoffArea":"Myrtle Ave, Glendale, NY, US"},
  {"rowKind":"other_earnings","dayLabel":"Tue, Mar 10","timeLabel":"5:20 PM","label":"Earnings Guarantee","amountCents":1500}
]}
"rangeLabel" is the white calendar/date-range button text (e.g. "3/10-3/11"); omit the field if no such button is visible. The second row above has NO day header visible above it in its frame, so its dayLabel is omitted.

2. Daily summary (Earnings tab, one day selected):
{"screenType":"daily_summary","date":"2026-03-11","onlineMin":310,"activeMin":280,"uberTripCount":11,"points":37,"netFareCents":8120,"otherEarningsCents":1500,"tipCents":2430,"totalCents":12050}
Omit "points" if not shown.

3. Weekly summary (Earnings tab, whole week):
{"screenType":"weekly_summary","weekStart":"2026-03-09","weekEnd":"2026-03-16","onlineMin":2105,"activeMin":1930,"uberTripCount":58,"points":189,"netFareCents":81240,"otherEarningsCents":4200,"tipCents":14380,"totalCents":99820}

Rules the data depends on - follow them exactly:
- ALL money is integer cents: $12.50 -> 1250. Never emit dollar strings or decimals for money.
- dayLabel is Uber's own date section header (e.g. "Tue, Mar 10"), copied exactly - and ONLY when a header is actually visible in the frame. Assign a row the nearest VISIBLE header ABOVE it. iOS pins the current section's header at the top of the list while scrolling; a header pinned at the very top counts as visible and is the section the first visible rows belong to - it does NOT mean you are at the top of the list.
- If NO header is visible above a row, OMIT the dayLabel field for that row entirely. Never send an empty string. Never infer a day from the date-range button, from clock times, or from any other clue - a day is either read from a visible header or left out.
- Post-midnight trips render under the prior evening's header. Trust the header; never re-date a row from its clock time.
- Capture EVERY fully readable row, including "You canceled" rows: status "driver_canceled". A "You canceled" row that shows a fee keeps that fee as totalCents ("$2.50 · You canceled" -> totalCents 250); only a row rendered $0.00 has totalCents 0. Every "You canceled" row has tipCents 0, tollCents 0, durationSec 0, miles 0 - canceled rows render NO duration or miles, and those zeros are the correct values, never NOT_IN_FRAME. These usually show a pickup street and an "Unknown" dropoff; if no merchant name is visible, use the pickup street text as "merchant".
- A run row may render its own "$X.XX Toll" line directly under its money+time header line: a toll reimbursement already included in the row's totalCents. Transcribe it as integer cents in tollCents ($3.25 -> 325). A fully visible row with NO Toll line has tollCents 0 - like tips, a toll renders as its own labeled line only when one exists, and its absence is the zero, never NOT_IN_FRAME.
- A row may be cut off at the image's top or bottom edge. If its merchant/pickup line or its time is not fully readable, SKIP the whole row: the overlapping capture that shows it fully is the one that reports it. If merchant and time ARE fully readable but ANY other field (duration, miles, money, type, or the dropoff line) is cut off by the image edge, emit the row and write exactly "NOT_IN_FRAME" as that field's value - the literal string, even for number fields. NOT_IN_FRAME means "the frame edge cut this off"; it is not a substitute for "Unknown", which is reserved for text the app itself renders on screen. Never fill a missing line or cut-off field with "Unknown", a guess, or text from a nearby row.
- NOT_IN_FRAME is ONLY for a value the image edge physically cuts through. A line the app never renders is not cut off: a fully visible row with no "$X.XX Tip" line has tipCents 0 (tips render as their own labeled line only when a tip exists), and a canceled row's missing duration/miles are the zeros from the cancel rule above. If a row's pixels are fully visible inside the frame, every field gets a value from these rules and NOT_IN_FRAME must not appear anywhere in it.
- Each row renders top to bottom: the money+time header line first, then the route map, then the merchant/pickup and dropoff text lines. Pair every money header ONLY with the text lines BELOW its own map. Text lines at the very top of the image sitting ABOVE any money header belong to a row whose header is cut off above the frame: that row is not fully readable, so SKIP it - never attach its text to the next header down. A row's Toll line, when present, sits between its header line and its map.
- The small route-map thumbnail inside each row is a PICTURE, not data: never read street names, neighborhood or borough labels, or place/POI pin names from the map image as merchant or dropoffArea. Row text lives only in the text lines below the map.
- "Customer canceled" rows that PAID a fee are status "customer_canceled_paid" with the fee as totalCents.
- durationSec is the raw duration in seconds: "57 min 30 sec" -> 3450. Do NOT round to minutes.
- timeLabel exactly as rendered: "4:56 PM" (no leading zero, uppercase AM/PM).
- type must be one of these STANDARD type values: "EATS Delivery", "Shop and pay", "Order and pay", "Courier", "Courier Saver". These are this tool's own standard names for the order types - the screen may change casing or wording over time ("SHOP AND PAY", "Eats delivery"); always output the standard form of the matching type. Only when a row's type matches none of the standards, transcribe its label verbatim so the new type surfaces loudly instead of being forced into a wrong bucket.
- merchant is the merchant/pickup line copied character for character, INCLUDING any parenthesized street or store detail: "CVS (12-08 Example Blvd.)" stays exactly that. Never drop the parenthetical, never abbreviate.
- dropoffArea is the entire dropoff line as rendered, complete: "Grand Ave, Ridgewood, NY, US" - never shorten it, never drop the ", NY, US" tail, never expand a partial one. "Unknown" stays "Unknown".
- Daily/weekly summary: the selected day is shown ONLY by the highlighted (blue) bar in the chart - read which bar is highlighted to determine "date". The breakdown must satisfy netFareCents + otherEarningsCents + tipCents = totalCents, and activeMin <= onlineMin. Read the numbers carefully; never invent or force them.
- Transcribe what is on screen. If a value is genuinely unreadable, re-read the image before answering; do not guess.`;

export const EXTRACTION_USER_PROMPT =
  'Extract this screenshot into the matching JSON shape from the system prompt. Respond with ONLY the JSON object.';

/** Field-level feedback for the bounded retry loop: zod issues (or a JSON
 * parse failure) go back to the model verbatim so it can self-correct.
 * Rejection pressure alone coerces fabrication, so known rejection classes
 * get explicit steering toward the honest exit: dayLabel -> omit the field
 * (never invent a day); sentinel -> omit the clipped row (never invent a
 * value). Finding record: workspace research/capture-findings.md. */
export function buildRetryFeedback(problems: readonly string[]): string {
  const lines = problems.map((problem) => `- ${problem}`).join('\n');
  const mentionsDayLabel = problems.some((problem) => problem.includes('dayLabel'));
  const dayLabelSteering = mentionsDayLabel
    ? '\nIf a row has no visible day header above it in the frame, OMIT the dayLabel field for that row entirely - do not send an empty string and do not invent a day.'
    : '';
  const mentionsSentinel = problems.some((problem) => NOT_IN_FRAME_PATTERN.test(problem));
  const sentinelSteering = mentionsSentinel
    ? '\nIf a field was cut off by the image edge, OMIT that entire row from "rows" - never replace NOT_IN_FRAME with a guessed or invented value; transcribe only what the app actually renders.'
    : '';
  return `Your previous JSON was rejected by schema validation. Problems:\n${lines}${dayLabelSteering}${sentinelSteering}\nRespond again with ONLY the corrected JSON object - same screenshot, same shape, no markdown fence.`;
}
