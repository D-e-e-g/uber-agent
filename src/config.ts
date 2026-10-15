import os from 'node:os';
import path from 'node:path';

export const CAPTURE_ROOT = path.join(
  os.homedir(),
  'Library/Mobile Documents/com~apple~CloudDocs/UberCaptures',
);

// Hand-verified golden ground truth (runs/days/weeks CSVs). Read-only by
// contract: eval-golden reads it as its comparison baseline and ingest
// REFUSES to write at or under it (PR #1 review I8 - the live store default
// ./data is a separate directory precisely so a day-level replace can never
// touch verified rows). Resolved against the working directory like every
// other dir default.
export const GOLDEN_DATA_DIR = path.resolve('golden');

// The web golden (M5 D9): the same week as the website serves it, landed
// through capture-week + set-day-minutes + ingest-web + fetch-weather into
// the store CSVs and committed. The settled totals (the late $2.58 Friday
// tip) make it the agent's default golden source from M5 PR 3 on; golden/
// stays the screenshot extractor's fixture. Built by the commands, so it is
// not write-guarded the way golden/ is.
export const GOLDEN_WEB_DATA_DIR = path.resolve('golden-web');
/** The --data label of that dir (its path relative to the repo), which the
 * capability eval's reference run keys on. */
export const GOLDEN_WEB_LABEL = path.basename(GOLDEN_WEB_DATA_DIR);

// Golden-week capture fixtures, committed beside the golden CSVs (captain
// decision 2026-08-25: private repo, fixtures in-tree) so local eval and CI
// grade byte-identical screenshots. eval-golden and show-cache default here;
// bare capture names still resolve under CAPTURE_ROOT (iCloud) for new weeks.
export const GOLDEN_CAPTURES_DIR = path.resolve('golden/captures');

// Extraction caches (M3 D3): the golden cache is a committed fixture - the 64
// grok-4.6 extractions of golden/captures that let CI run eval-golden
// keyless - while everything extracted from a live week is the driver's real
// earnings and stays out of git (.gitignore: /.cache/* except golden). A
// command's cache defaults to whichever matches its captures (cli.ts), so a
// live ingest can never land cache files beside the committed ones.
export const GOLDEN_CACHE_DIR = path.resolve('.cache/golden');
export const LIVE_CACHE_DIR = path.resolve('.cache/live');

// Extractor model (PRD b2: the model is config, never a code dependency).
// Decision 2026-08-14: grok-4.6 (driver order; supersedes the 2026-07-03
// claude-opus-4-8 default, which always needed the env override in practice).
// Override per run via env when testing other models against the golden eval.
// Claude overrides must be adaptive-thinking-capable (Opus/Sonnet 4.6 or
// newer); the Anthropic adapter always requests adaptive thinking, which
// older tiers (e.g. Haiku 4.5) reject.
// || (not ??): an empty UBER_AGENT_LLM_MODEL means "unset", never an empty
// model id (which createAdapter would refuse as an unknown model).
export const LLM_MODEL = process.env.UBER_AGENT_LLM_MODEL || 'grok-4.6';

// The market-level weather point (M3 D2): ONE coordinate for the whole
// operating market. Woodside/Maspeth is the centre of where the golden week's
// dropoffs cluster (Astoria, Elmhurst, Flushing, Forest Hills, north
// Brooklyn); the archive resolves it to its ~11 km reanalysis grid cell anyway,
// which is exactly the "hourly weather barely varies across the market"
// granularity D2 accepted.
export const MARKET_LATITUDE = 40.74;
export const MARKET_LONGITUDE = -73.9;
// The market clock. weather.csv hours are LOCAL hours here, the same clock a
// run's calendar timestamp resolves to, so the join is by (date, hour) alone.
export const MARKET_TIMEZONE = 'America/New_York';
