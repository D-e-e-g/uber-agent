# uber-agent

A personal tool for one Uber delivery driver. Each pay week is pulled from
the earnings website in the driver's own signed-in Chrome (phone screenshots
of the app remain the fallback) and becomes a reconciled trip and shift
dataset, hourly weather is joined to every run, and a chat agent answers
"when, where, what to drive" questions from that history with grounded,
query-backed answers.

Single-user by design. Requirements, decisions and status live in the agent
workspace beside this repo (`../uber-agent-workspace/`), not here.

## Setup

Node 24.15 or newer (`node:sqlite`). One model, `grok-4.6` on xAI, for both
extraction and chat:

```sh
npm install
export XAI_API_KEY=...            # or put it in .env and `set -a; source .env; set +a`
export UBER_AGENT_LLM_MODEL=...   # optional override; grok-* or claude-* ids only
npm run build
```

Keyless commands (`capture-week`, `set-day-minutes`, `ingest-web`,
`weekly-summary`, `recommend`, `fetch-weather`, `show-cache`, `eval-golden --cache-only`) never need the key. Every other command that calls the model refuses up front, naming
the missing variable, before it reads or writes a file. The one exception
is the plain weekly summary (`weekly-brief`, and `ingest-web` when a week
lands): it makes one small model call when the key is set, and prints the
numbers report with a line saying why when it is not.

## Commands

The web path (the default since M5): one attended pull per pay week from
drivers.uber.com in your own signed-in Chrome, the two daily minutes typed,
the week replayed through the gate.

```text
node dist/cli.js capture-week --week <YYYY-MM-DD, a Monday> [--out <dir>]   (attaches to your signed-in Chrome)
node dist/cli.js set-day-minutes <YYYY-MM-DD> <online-min> <active-min> [--data <data-dir>]
node dist/cli.js ingest-web <captures-web/week-dir> [--data <data-dir>]
node dist/cli.js weekly-brief [--week <YYYY-MM-DD, a Monday>] [--data <data-dir>]
node dist/cli.js weekly-summary [--week <YYYY-MM-DD, a Monday>] [--data <data-dir>]
node dist/cli.js recommend [--for <YYYY-MM-DD>] [--data <data-dir>]
node dist/cli.js fetch-weather [--from <YYYY-MM-DD> --to <YYYY-MM-DD>] [--data <data-dir>]
node dist/cli.js chat [--data <data-dir>]...   (default: ./data)
node dist/cli.js eval-capability [--data <data-dir>]... [--report <file>]   (same --data default as chat)
node dist/cli.js pin-references [--data <data-dir>]   (writes <data-dir>/references.json)
```

- `capture-week`: the pay week's feed rows, one trip card per run and the
  weekly statement PDF, pulled as the site serves them into
  `captures-web/<week>/` (gitignored: ids, addresses, map URLs). It runs
  inside the earnings tab of your running Chrome through the
  `chrome-devtools-axi` bridge, so your session cookies never leave the
  browser: set `CHROME_DEVTOOLS_AXI_AUTO_CONNECT=1` (and a
  `CHROME_DEVTOOLS_AXI_SESSION`), open `https://drivers.uber.com/earnings/activities`,
  select that tab with `chrome-devtools-axi selectpage <id>`, then run it. It
  refuses without the flag (it never launches a browser of its own), when the
  selected tab is not an earnings page, and when the week's statement is not
  published yet (pull after the week closes). About 70 calls a week, paced
  (2 s between feed pages, 3 s between cards); if the site raises its bot
  defense, wait a few minutes and run it again, it resumes from the cards
  already saved.
- `set-day-minutes`: the day's Online and Active minutes as the app shows
  them, typed once per worked day into `minutes.csv` beside the other CSVs
  (replace by date). The site serves the runs and the statement but no
  per-day minutes. They are optional: a worked day with none typed still
  lands, with its trips and pay and its minutes left empty (unknown, never
  0), and `ingest-web` names those days. Type them later and replay the
  same capture to fill them in. Keyless; refuses `golden/`.
- `ingest-web`: the keyless replay of a captured week: rows normalized (the
  earnings day starts at 4 AM, money from the trip card's settled breakdown),
  the statement PDF read for the week's Fare, Other earnings, Tip and Your
  earnings, day rows derived from the rows with the typed minutes, and the
  same reconcile gate as the screenshot path: the week's money must equal
  the statement to the cent or nothing is written (the report says what
  to do: pull again after the tips settle, or capture the later week that
  pays a late tip). Late-paid money counts in the week earned, where the trips are: a
  tip or an adjustment paid a week or two later is printed on the later
  statement under "Events from previous weeks". The later week lands with
  its own money alone and its report names the week the money was earned
  in, read from the event dates in the statement's Transactions list. The
  week earned takes the money in when the statements of the 5 weeks after
  it, pulled beside it, pay exactly what its trips hold over its own
  statement, part by part. If they pay anything else for it, the week is
  refused by name: pull it again. A day with no typed minutes lands
  without them, and the week's
  minutes are then unknown too: pay for each hour online is unknown for
  that day and that week, and everything that reads it says so instead of
  printing a rate (the weekly summary, `recommend`, the chat's `day_rates`
  view, which holds only days with online time). Pay for each hour on a
  trip, the zones, the trip types and the times of day read every trip and
  are whole. Three cases the site serves oddly land with a note in the report. A
  paid Quest is its own `Promotion` group on the statement and two rows in
  the feed (a marker and a payout): it is counted once, as other earnings. A
  bundled run that took on more orders after its feed row was written is
  taken whole from its trip card (money, duration, distance), because the
  row still shows the first order alone. Any other run whose feed row and
  trip card disagree on the money (a tip added after the row was written)
  takes the card's money and keeps the row's duration and distance; the
  week must still match the statement to the cent, so a week whose cards
  do not sum to it stays out. A trip card is read as the site
  prints it. A toll it pays back beside the pay ("Refunds: Toll", after
  "Your earnings") is kept on the run and is in no pay figure, however
  large. An adjustment it prints under "Other earnings" is filed under the
  day's other earnings, as the statement files it, and not under fare. The
  week's money must still equal the statement to the cent, part by part.
  Lands in `./data` by default. A
  passing replay prints the landed week's plain summary under its report
  (what `weekly-brief` prints for that week).
- `weekly-brief`: one week's summary in plain English, the latest stored
  week when none is named, in two layers. **This week**, kept narrow: how
  much you made (held against a usual week), and what stood out, with a
  keep-doing line under it. **Your record, updated with this week**: where
  you make the most, which delivery types and which time of day rank
  highest. Each of those three names the leader of your whole record with
  its rate, the trips that rate rests on and what this week held for it,
  then what the week changed at the top of the ranking (the old leader when
  it no longer leads, a group new to the top three), or that nothing
  changed.
  Code decides what is said and the model only words it, in one call with
  no query. Code picks what stood out: a zone, type or time of day 15% or
  more from its usual, and the minutes online with no trip an hour or more
  off a usual week, at most three. Code builds the keep-doing list: every
  group with more than 5 trips that week, at or above its usual, in a place
  you can choose. Code then holds the reply before a word of it prints:
  every number must be a figure of the sheet the answer cites, of its own
  kind and unit (dollars to the cent, a percent, "12 trips", a place such
  as "4th"); a gap must come with the two figures it compares; a figure of
  a group must be said of that group by name, a whole borough as "all of
  Brooklyn"; each answer must say what it owes and speak of nothing else
  (no "best this week" or "most dollars this week" lines); and the
  direction the reply declares for each gap must be the sheet's own. What
  code cannot hold is the wording around those: a sentence that says "up"
  against its own declared "down", a second group named beside the figure's
  own, or a number word with no unit after it. That part is yours to read.
  A reply that fails is sent back with the reasons, at most 3 tries. With no
  key, or when the model step fails, the numbers report prints instead,
  under one line saying why; the exit code stays 0.
- `recommend`: before a shift, what your record says of one day (today on
  the 4 AM day when none is named). Code works out and prints every line
  (no model call, keyless, the same text for the same store and day):
  - **The day**: that day of the week by pay for each hour online with
    promotions left out, placed among the days of the week with more than
    3 days. A promotion is earned over a week and paid on one day, so with
    promotions in, that day would lead for the wrong reason; what they
    added is said beside.
  - **When**: the times of day you drive now, by pay for each hour on a
    trip over that day of the week (over every day when the day of the
    week has too few days). Beside a time, the wait after a trip that half
    its waits stay under, with how many waits that is, and nothing on 5
    waits or fewer. "Now" is more than 5 trips in the last 4 worked weeks
    on record; the other times are left out and said in one line, with the
    trips they did have in those weeks. No time is named as the pick: the
    record is too short to check one yet.
  - **Where orders went**: the first three zones of the record's ranking
    (dropoff zones). Where you were waiting when an offer came is not on
    record, so nothing says where to wait.
  - **Rain**: what trips in rain paid against dry, as a fact, when each
    rests on more than 5 trips and more than 3 days. There is no forecast.
  - **How sure**: how much record there is and how old it is on that day.
- `weekly-summary`: one week's numbers report, the latest stored week when none is
  named, computed by code from the read model the chat queries (no model
  call, keyless, the same text for the same store). Five sections, each
  closed by a trust line in the chat's words: the week's own numbers (its
  week row, the money the gate held to the statement); the trend against
  the 4 worked weeks before it (never fewer than 3, a missing week between
  them named); then dropoff zones, trip types and time-of-day bands ranked
  by pay for each hour on a trip over the record up to that week, the
  week's own figure beside each. A group of 5 or fewer trips is reported,
  never ranked or rated, and so is a zone that is not a place to choose
  (borough unknown, a locality not seen before, no zone read).
- `fetch-weather`: hourly weather from the Open-Meteo archive for the days in
  the store, written to `weather.csv` beside the other CSVs.
- `pin-references`: derives one data dir's reference pins from its own read
  model (`src/eval/references.ts` holds the templates: fixed slices such as
  EATS against Shop and pay, and leaders such as the best thick weekday,
  window or zone) and writes them beside its CSVs as `references.json`.
  `golden-web/references.json` is committed and verified in CI; his real
  weeks are judged on a dated snapshot (`data-snapshots/<date>/`, a copy of
  `./data` that stays out of git) pinned the same way and re-pinned when a
  new snapshot is cut:

  ```sh
  cp -R data data-snapshots/2026-10-16
  node dist/cli.js pin-references --data data-snapshots/2026-10-16
  node dist/cli.js eval-capability --data data-snapshots/2026-10-16 --report ../uber-agent-workspace/reports/m5-capability-run.md
  ```

- `chat` and `recommend`: asked whether, when or where to go out on a day
  you name ("should I go out Saturday?", "when should I drive tomorrow?"),
  the chat calls a third tool, `recommend`, instead of writing SQL: code
  works out the same recommendation the `recommend` command prints and
  hands it back as one result table, so one question has one answer
  wherever you ask it. The checks that hold an answer to a query's cells
  hold it to that table too: every number a cell, the sample a count, and
  a row marked thin (a day of the week with too few days, a time of day
  left out or with too few trips) reported, never ranked. Every count is
  its own row (how old the record is, how many days of the week can be
  rated), so a count can never stand in for dollars or a percent. The
  table leaves out rain and the waits the command prints: in chat those
  are a query, held to the chat's own rules for them. A day already past
  is sent back. A question about your record in general is still answered
  by SQL.
- `chat`: a session over the read model built from every `--data` dir
  (default: `./data`, his own ingested weeks; `golden-web`, the golden week as
  the website serves it, is the offline fixture and is read only when named).
  The model writes one SQL query at a time against a read-only
  in-memory database; the harness runs it, marks thin groups, and prints
  each answer the way an oracle would: one to three plain sentences, then
  its trust line (`solid`, `partly thin: N of M`, `no call` or
  `not-in-data`, naming what the answer did, with the sample size). Type `why` to see what the last answer rests on: its
  caveats, the queries it cited with the guard's verdicts, and anything it
  ranked. `exit` or end of input ends the session. Nothing is remembered
  across sessions.
- `eval-capability`: the ten practical questions of
  `../uber-agent-workspace/prds/capability-test.md` plus its eval-only trick
  question, each in a fresh session over the same `--data` dirs as `chat`,
  with the harness's mechanical checks per answer (grounded; every number in
  the answer is a cell of a cited result or a number from the question; the
  trust word is honest against the cited rows; caveats present; zone quality
  labelled) and a transcript for the driver to grade: the plain answers
  first, then each question's details and a verdict line. Over exactly one
  `--data` dir that carries `references.json`, the `referenceNumbers` check
  also holds every answer to that dir's pins (the facts a correct answer
  must contain and the honest trust words), after reading every pin back
  against the data: a stale file refuses the run before the first paid
  call. With two dirs, or a dir without the file, the check is skipped and
  says so. The numbers check reads digits, so the transcript also lists,
  per answered question, every cardinal number written as a word in the
  answer ("Two of those days") with the words around it, and the run's
  total in the header: reported for the driver's eye, never a check, never
  a reason to send a reply back. The transcript defaults to the agent workspace
  (`../uber-agent-workspace/reports/capability-run.md`) because it holds
  real earnings numbers; it never belongs in this repo. This is a paid run:
  about one model call per query plus one per answer.

### Fallback path (screenshots)

Kept, tested and run in CI; used when the website cannot be pulled.

```text
node dist/cli.js ingest <captures-dir> [--data <data-dir>] [--cache <cache-dir>]
node dist/cli.js extract <image-or-folder>... [--cache <cache-dir>]
node dist/cli.js show-cache [captures-dir] [--cache <cache-dir>]
node dist/cli.js eval-golden [captures-dir] [--data <data-dir>] [--cache <cache-dir>] [--cache-only]
```

- `ingest`: extract a week of screenshots, assemble runs, days and the week,
  and land them in the live store (`./data`, gitignored) only when every day
  and the week reconcile to the penny against the app's own summaries. A
  partial week is refused and the store is left untouched.
- `eval-golden`: the same pipeline over the committed golden week
  (`golden/`), scored field by field against the verified CSVs.
  `--cache-only` serves every extraction from the committed cache, so CI runs
  it without a key.

## Trust boundary

Screenshots, the website's JSON and model output are untrusted. The reconcile
gate decides what lands in the store; the CSVs on the far side are trusted.
On the web path the day rows are derived from the runs, so the gate's
independent check is the week's money against Uber's own statement. In chat,
the model proposes queries and answers; the harness runs the SQL read-only,
refuses an answer that cites a query it never ran or ranks a group the data
cannot support, and sends the refusal back to the model; when the model
never produces an accepted answer, the turn fails and the reasons are
printed. The capability eval measures what the loop lets through: every
number in an answer must be a cited cell, and the trust word must be honest
against the rows; those checks live in the report only, so they can fail.

## Development

```sh
npx vitest run                                   # bare; read its exit code
npx tsc --noEmit && npx eslint . && npx prettier --check .
npm run build && node dist/cli.js eval-golden --cache-only
```

Tests read only `golden/`, `golden-web/` and synthetic inputs, never `./data`
or `captures-web/`.
