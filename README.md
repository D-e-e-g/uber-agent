# uber-agent

A personal tool for one Uber delivery driver. Phone screenshots of the app's
earnings screens become a reconciled trip and shift dataset, hourly weather is
joined to every run, and a chat agent answers "when, where, what to drive"
questions from that history with grounded, query-backed answers.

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

Keyless commands (`show-cache`, `eval-golden --cache-only`, `fetch-weather`)
never need the key. Any command that calls the model refuses up front, naming
the missing variable, before it reads or writes a file.

## Commands

```text
node dist/cli.js ingest <captures-dir> [--data <data-dir>] [--cache <cache-dir>]
node dist/cli.js eval-golden [captures-dir] [--data <data-dir>] [--cache <cache-dir>] [--cache-only]
node dist/cli.js extract <image-or-folder>... [--cache <cache-dir>]
node dist/cli.js show-cache [captures-dir] [--cache <cache-dir>]
node dist/cli.js fetch-weather [--from <YYYY-MM-DD> --to <YYYY-MM-DD>] [--data <data-dir>]
node dist/cli.js set-day-minutes <YYYY-MM-DD> <online-min> <active-min> [--data <data-dir>]
node dist/cli.js chat [--data <data-dir>]...   (default: ./data and golden)
node dist/cli.js eval-capability [--data <data-dir>]... [--report <file>]   (same --data default as chat)
```

- `ingest`: extract a week of screenshots, assemble runs, days and the week,
  and land them in the live store (`./data`, gitignored) only when every day
  and the week reconcile to the penny against the app's own summaries. A
  partial week is refused and the store is left untouched.
- `eval-golden`: the same pipeline over the committed golden week
  (`golden/`), scored field by field against the verified CSVs.
  `--cache-only` serves every extraction from the committed cache, so CI runs
  it without a key.
- `fetch-weather`: hourly weather from the Open-Meteo archive for the days in
  the store, written to `weather.csv` beside the other CSVs.
- `set-day-minutes`: the day's Online and Active minutes as the app shows
  them, typed once per worked day into `minutes.csv` beside the other CSVs
  (replace by date). The web capture path (the next PR) needs them: the
  earnings site serves the runs and the statement but no per-day minutes.
  Keyless; refuses `golden/`.
- `chat`: a session over the read model built from every `--data` dir
  (default: `./data` and `golden`). The model writes one SQL query at a time
  against a read-only in-memory database; the harness runs it, marks thin
  groups, and prints each answer with its trust word (solid, thin, too-thin
  or not-in-data) and sample size, caveats and the queries it rests on. `exit` or end of input ends the session. Nothing is
  remembered across sessions.
- `eval-capability`: the 10 questions of
  `../uber-agent-workspace/prds/capability-test.md`, each in a fresh session
  over the same `--data` dirs as `chat`, with the harness's mechanical checks
  per answer (grounded; every number in the answer is a cell of a cited
  result or a number from the question; the trust word is honest against the
  cited rows; caveats present; zone quality labelled) and a transcript for
  the driver to grade. The transcript defaults to the agent
  workspace (`../uber-agent-workspace/reports/m4-capability-run.md`) because
  it holds real earnings numbers; it never belongs in this repo. This is a
  paid run: about one model call per query plus one per answer.

## Trust boundary

Screenshots and model output are untrusted. The reconcile gate decides what
lands in the store; the CSVs on the far side are trusted. In chat, the model
proposes queries and answers; the harness runs the SQL read-only, refuses an
answer that cites a query it never ran or ranks a group the data cannot
support, and sends the refusal back to the model; when the model never
produces an accepted answer, the turn fails and the reasons are printed.

## Development

```sh
npx vitest run                                   # bare; read its exit code
npx tsc --noEmit && npx eslint . && npx prettier --check .
npm run build && node dist/cli.js eval-golden --cache-only
```

Tests read only `golden/` and synthetic inputs, never `./data`.
