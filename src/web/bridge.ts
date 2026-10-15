import { execFile } from 'node:child_process';
import { z } from 'zod';
import { errorMessageOf } from '../errors.js';
import type { WeekBounds } from '../schemas.js';
import {
  parseFeedPage,
  parseRpcEnvelope,
  parseStatementHistory,
  parseStatementPdf,
  parseTripCard,
  type FeedPage,
  type StatementHistory,
  type StatementPdf,
  type TripCard,
} from './schemas.js';

// The transport to drivers.uber.com: a JavaScript snippet run inside the
// driver's own signed-in Chrome tab through the chrome-devtools-axi bridge
// (`eval --full`), so the request carries his session cookies and the page's
// CSRF header and this process never holds a credential. The bridge is the
// only thing here that touches the outside world and it sits behind
// `BridgeRunner`, so every test runs without Chrome. (Verified against the
// real bridge 2026-10-12: `eval` prints the value's JSON text as a JSON
// string; the fake spawns in the tests encode the same way.) Facts from the Task 4
// spike (workspace research/web-capture-transport.md): `x-csrf-token: x` is
// required, the `x-uber-earnings-web` token in the page's `$__keep-headers__$`
// meta tag is optional and read inside the snippet when present; a feed page
// body keeps the week's dates beside the cursor; the rate limit answers HTTP
// 200 with a failure body and the retry is the same body after 5 s; 2 s
// between feed pages holds, 1 s trips it. The bot defense (first real pull,
// 2026-10-12) answered HTTP 403 with a challenge body after 28 trip cards at
// 1.5 s and cleared by itself minutes later: cards are paced 3 s apart, a
// challenge refuses at once, and capture-week resumes from the cards on disk.

/** Runs one snippet in the selected tab and resolves with its decoded value. */
export type BridgeRunner = (snippet: string) => Promise<unknown>;

export interface SpawnResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** The slice of child_process the runner needs - injectable for tests. */
export type SpawnLike = (file: string, args: readonly string[]) => Promise<SpawnResult>;

const BRIDGE_COMMAND = 'chrome-devtools-axi';
/** A week is about 70 calls; one hung bridge call must not stall the pull. */
const BRIDGE_TIMEOUT_MS = 60_000;
/** The statement PDF is 374 KB of base64 in one result line. */
const BRIDGE_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

/** A rate-limit failure body: the same body again after this pause, up to
 * MAX_RATE_LIMIT_RETRIES times (four calls in all), then refusal. */
const RATE_LIMIT_PAUSE_MS = 5000;
const MAX_RATE_LIMIT_RETRIES = 3;
const FEED_PAGE_SPACING_MS = 2000;
const TRIP_CARD_SPACING_MS = 3000;

const RATE_LIMIT_PATTERN = /rate limit/i;
const RESULT_LINE_PATTERN = /^result: (.*)$/m;
/** Enough of a wrong output to recognize it verbatim, never the whole 400 KB. */
const QUOTE_LIMIT = 300;

function quote(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > QUOTE_LIMIT ? `${trimmed.slice(0, QUOTE_LIMIT)}...` : trimmed;
}

// --- the real spawn ---

export const execFileSpawn: SpawnLike = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      { timeout: BRIDGE_TIMEOUT_MS, maxBuffer: BRIDGE_MAX_OUTPUT_BYTES },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        if (typeof error.code !== 'number') {
          // Not an exit code: the binary is missing, was killed on timeout, or
          // overflowed the buffer. Name it; there is no output to decode. Node's
          // message repeats the whole command line, snippet included.
          reject(
            new Error(`${BRIDGE_COMMAND} could not run: ${quote(error.message)}`, { cause: error }),
          );
          return;
        }
        resolve({ code: error.code, stdout, stderr });
      },
    );
  });

// --- the runner ---

/** The bridge prints `result: <JSON>` where the JSON is a STRING holding the
 * returned value's own JSON text (it stringifies the value, then encodes that
 * text as a JSON string), so the value comes back after two decodes. The
 * snippets return plain values, never pre-stringified ones. */
function decodeResult(stdout: string): unknown {
  const match = RESULT_LINE_PATTERN.exec(stdout);
  if (match === null || match[1] === undefined) {
    throw new Error(`${BRIDGE_COMMAND} eval returned no result line: ${quote(stdout)}`);
  }
  let outer: unknown;
  try {
    outer = JSON.parse(match[1]);
  } catch (error: unknown) {
    throw new Error(
      `${BRIDGE_COMMAND} eval result line is not JSON (${errorMessageOf(error)}): ${quote(match[1])}`,
      { cause: error },
    );
  }
  if (typeof outer !== 'string') {
    throw new Error(
      `${BRIDGE_COMMAND} eval result is not JSON text as the snippet returns (a JSON string holding JSON): ${quote(match[1])}`,
    );
  }
  try {
    return JSON.parse(outer);
  } catch (error: unknown) {
    throw new Error(
      `${BRIDGE_COMMAND} eval result string is not JSON (${errorMessageOf(error)}): ${quote(outer)}`,
      { cause: error },
    );
  }
}

/** The real runner: one `chrome-devtools-axi eval --full <snippet>` per call
 * against the bridge's selected tab (the caller makes sure it is an earnings
 * page). Connection settings come from the environment the driver sets
 * (CHROME_DEVTOOLS_AXI_AUTO_CONNECT, CHROME_DEVTOOLS_AXI_SESSION). */
export function createBridgeRunner(spawn: SpawnLike = execFileSpawn): BridgeRunner {
  return async (snippet) => {
    const { code, stdout, stderr } = await spawn(BRIDGE_COMMAND, ['eval', '--full', snippet]);
    if (code !== 0) {
      throw new Error(
        `${BRIDGE_COMMAND} eval exited ${String(code)}: ${quote(stderr.trim() === '' ? stdout : stderr)}`,
      );
    }
    return decodeResult(stdout);
  };
}

// --- snippets ---

export type EarningsRpcName =
  'getWebActivityFeed' | 'getTrip' | 'getStatementHistory' | 'getStatementPDF';

/** The page's own header store: `<meta id="$__keep-headers__$">` holding
 * JSON with every quote written as the literal `"`. */
const KEEP_HEADERS_META_ID = '$__keep-headers__$';

interface FeedPageBody {
  startDateIso: string;
  endDateIso: string;
  paginationOption: { cursor?: string };
}

/** The feed body: the dates ALWAYS ride with the cursor (cursor-only is
 * refused by the site as "Invalid start date"). */
export function feedPageBody(week: WeekBounds, cursor: string | null): FeedPageBody {
  return {
    startDateIso: week.weekStart,
    endDateIso: week.weekEnd,
    paginationOption: cursor === null ? {} : { cursor },
  };
}

/** The JavaScript run in the tab for one RPC. It POSTs the body with the
 * session cookies and the two required headers, adds the page's own extra
 * headers when the meta tag is present, and returns the HTTP status with the
 * raw response text (a 403 is plain text, not JSON) as one object. The
 * body appears verbatim as a JSON object literal (valid JavaScript, so no
 * value can break out of it) and the page re-serializes it. */
export function rpcSnippet(name: EarningsRpcName, body: unknown): string {
  const bodyJson = JSON.stringify(body);
  return [
    'async () => {',
    `  const meta = document.getElementById(${JSON.stringify(KEEP_HEADERS_META_ID)});`,
    `  const pageHeaders = meta ? JSON.parse(meta.content.replace(/\\\\u0022/g, '"')) : {};`,
    `  const headers = { 'content-type': 'application/json', 'x-csrf-token': 'x', ...pageHeaders };`,
    `  const response = await fetch(${JSON.stringify(`/earnings/api/${name}?localeCode=en`)}, {`,
    `    method: 'POST',`,
    `    credentials: 'include',`,
    '    headers,',
    `    body: JSON.stringify(${bodyJson}),`,
    '  });',
    '  const text = await response.text();',
    '  return { httpStatus: response.status, text };',
    '}',
  ].join('\n');
}

/** The bridge's selected tab URL, through the same runner. */
export async function readPageUrl(runner: BridgeRunner): Promise<string> {
  const url = await runner('() => location.href');
  if (typeof url !== 'string') {
    throw new Error(
      `the bridge did not return the page URL: ${quote(JSON.stringify(url) ?? 'undefined')}`,
    );
  }
  return url;
}

// --- the paced, retrying RPC client ---

const RpcTransportResultSchema = z.object({ httpStatus: z.number().int(), text: z.string() });

export type Sleep = (ms: number) => Promise<void>;

export interface EarningsRpcOptions {
  runner: BridgeRunner;
  sleep?: Sleep;
  /** A millisecond clock, for the spacing between calls of one kind. */
  now?: () => number;
}

export interface EarningsRpc {
  feedPage(week: WeekBounds, cursor: string | null): Promise<FeedPage>;
  trip(uuid: string): Promise<TripCard>;
  statementHistory(month: number, year: number): Promise<StatementHistory>;
  statementPdf(token: string): Promise<StatementPdf>;
}

/** The call kinds that are paced independently; the statement calls are two
 * per week and need no spacing. */
type PacedKind = 'feedPage' | 'tripCard';
const SPACING_MS: Readonly<Record<PacedKind, number>> = {
  feedPage: FEED_PAGE_SPACING_MS,
  tripCard: TRIP_CARD_SPACING_MS,
};

const defaultSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

type RpcOutcome =
  | { kind: 'success'; data: unknown }
  | { kind: 'failure'; message: string }
  | { kind: 'bot-defense'; host: string };

const BOT_DEFENSE_CHALLENGE = 'challenge';

/** The host of the challenge URL alone: its query string is an opaque token. */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'the challenge page';
  }
}

/** One snippet, decoded and classified; the transport result must be the
 * `{httpStatus, text}` the snippet returns and the text must be JSON. */
async function callOnce(
  runner: BridgeRunner,
  name: EarningsRpcName,
  snippet: string,
): Promise<RpcOutcome> {
  const raw = await runner(snippet);
  const transport = RpcTransportResultSchema.safeParse(raw);
  if (!transport.success) {
    throw new Error(
      `${name} returned an unexpected bridge result: ${quote(JSON.stringify(raw) ?? 'undefined')}`,
    );
  }
  const { httpStatus, text } = transport.data;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch (error: unknown) {
    throw new Error(`${name} answered HTTP ${String(httpStatus)} with non-JSON: ${quote(text)}`, {
      cause: error,
    });
  }
  const envelope = parseRpcEnvelope(body, name);
  if (envelope.status === 'success') return { kind: 'success', data: envelope.data };
  const botdefense = envelope.metadata?.botdefense;
  if (botdefense !== undefined && botdefense.state === BOT_DEFENSE_CHALLENGE) {
    return { kind: 'bot-defense', host: hostOf(botdefense.url) };
  }
  return {
    kind: 'failure',
    message: envelope.data?.message ?? `HTTP ${String(httpStatus)} failure with no message`,
  };
}

/** The same body again after a pause while the site reports its rate
 * limit; any other failure is final at once. */
async function callWithRetry(
  runner: BridgeRunner,
  sleep: Sleep,
  name: EarningsRpcName,
  snippet: string,
): Promise<unknown> {
  for (let retries = 0; ; retries += 1) {
    const outcome = await callOnce(runner, name, snippet);
    if (outcome.kind === 'success') return outcome.data;
    if (outcome.kind === 'bot-defense') {
      throw new Error(
        `${name}: the site raised a bot-defense challenge (${outcome.host}) after a burst of calls - ` +
          'wait a few minutes with the earnings tab still open, then run the command again; it resumes ' +
          'from the cards already saved',
      );
    }
    if (!RATE_LIMIT_PATTERN.test(outcome.message)) {
      throw new Error(`${name} failed: ${outcome.message}`);
    }
    if (retries >= MAX_RATE_LIMIT_RETRIES) {
      throw new Error(
        `${name} still rate limited after ${String(retries)} retries of the same body ${String(RATE_LIMIT_PAUSE_MS)} ms apart: ${outcome.message}`,
      );
    }
    await sleep(RATE_LIMIT_PAUSE_MS);
  }
}

/** Create the client over a runner. Immutable from the outside; the only
 * state is the end time of the last call of each paced kind. */
export function createEarningsRpc(options: EarningsRpcOptions): EarningsRpc {
  const { runner, sleep = defaultSleep, now = Date.now } = options;
  const lastCallEndedAt = new Map<PacedKind, number>();

  async function pace(kind: PacedKind): Promise<void> {
    const endedAt = lastCallEndedAt.get(kind);
    if (endedAt === undefined) return;
    const remaining = SPACING_MS[kind] - (now() - endedAt);
    if (remaining > 0) await sleep(remaining);
  }

  /** Pacing is stamped whatever the outcome, so a refused call still holds
   * the next one off the rate limit. */
  async function call(
    name: EarningsRpcName,
    body: unknown,
    paced: PacedKind | null,
  ): Promise<unknown> {
    if (paced !== null) await pace(paced);
    try {
      return await callWithRetry(runner, sleep, name, rpcSnippet(name, body));
    } finally {
      if (paced !== null) lastCallEndedAt.set(paced, now());
    }
  }

  return {
    feedPage: async (week, cursor) =>
      parseFeedPage(await call('getWebActivityFeed', feedPageBody(week, cursor), 'feedPage')),
    trip: async (uuid) => parseTripCard(await call('getTrip', { tripUUID: uuid }, 'tripCard')),
    statementHistory: async (month, year) =>
      parseStatementHistory(await call('getStatementHistory', { month, year }, null)),
    statementPdf: async (token) =>
      parseStatementPdf(await call('getStatementPDF', { token }, null)),
  };
}
