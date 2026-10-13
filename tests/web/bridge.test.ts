import { describe, expect, it, vi } from 'vitest';
import {
  createBridgeRunner,
  createEarningsRpc,
  execFileSpawn,
  feedPageBody,
  rpcSnippet,
  type BridgeRunner,
  type SpawnLike,
  type SpawnResult,
} from '../../src/web/bridge.js';
import { parseFeedPage, parseTripCard } from '../../src/web/schemas.js';
import { loadEnvelopeFixture } from './fixtures.js';

// Every fixture is SYNTHETIC (invented uuids, addresses, money, epochs).
const loadBody = loadEnvelopeFixture;

const WEEK = { weekStart: '2026-06-01', weekEnd: '2026-06-08' };
const CURSOR = '1780300800|1780444444';
const RATE_LIMIT_MESSAGE =
  'caller "earnings-web" to "EarningsAggregator::getWebActivityFeed" procedure is receiving traffic above rate limit config; dropping excess';

/** What the bridge prints for a snippet that returned JSON.stringify(payload). */
function bridgeStdout(payload: unknown, preamble = ''): string {
  return `${preamble}result: ${JSON.stringify(JSON.stringify(payload))}\n`;
}

function spawnResolving(result: SpawnResult) {
  return vi.fn<SpawnLike>(() => Promise.resolve(result));
}

/** The runner's result for an RPC: the page's HTTP status and raw response text. */
function rpcResult(body: unknown, httpStatus = 200): { httpStatus: number; text: string } {
  return { httpStatus, text: JSON.stringify(body) };
}

function failureBody(message: string): unknown {
  return { status: 'failure', data: { message, code: 'unknown type' } };
}

/** The opaque query token of the synthetic challenge URL; never echoed. */
const CHALLENGE_TOKEN = 'c3ludGhldGljLWNoYWxsZW5nZQ';

/** The failure body the site answers once it wants a bot-defense challenge
 * passed: no data key, the challenge under metadata.botdefense. */
function botDefenseBody(): unknown {
  return {
    status: 'failure',
    metadata: {
      botdefense: {
        state: 'challenge',
        url: `https://def.uber.com/en/challenge?from_service=earnings-web&q=${CHALLENGE_TOKEN}`,
      },
    },
  };
}

/** Fakes for createEarningsRpc: a scripted runner, a recording sleep, a frozen clock. */
function rpcHarness(...results: unknown[]) {
  const runner = vi.fn<BridgeRunner>();
  for (const result of results) runner.mockResolvedValueOnce(result);
  const sleep = vi.fn<(ms: number) => Promise<void>>(() => Promise.resolve());
  let clockMs = 1_780_400_000_000;
  const now = (): number => clockMs;
  const advance = (ms: number): void => {
    clockMs += ms;
  };
  const rpc = createEarningsRpc({ runner, sleep, now });
  return { runner, sleep, advance, rpc };
}

function sleptFor(sleep: { mock: { calls: [number][] } }): number[] {
  return sleep.mock.calls.map(([ms]) => ms);
}

describe('createBridgeRunner', () => {
  it('runs the snippet through chrome-devtools-axi eval --full', async () => {
    // Arrange
    const spawn = spawnResolving({ code: 0, stdout: bridgeStdout({ ok: true }), stderr: '' });
    const runner = createBridgeRunner(spawn);

    // Act
    await runner('return JSON.stringify({ ok: true })');

    // Assert
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledWith('chrome-devtools-axi', [
      'eval',
      '--full',
      'return JSON.stringify({ ok: true })',
    ]);
  });

  it('resolves with the twice-decoded payload of the result line, skipping preamble lines', async () => {
    // Arrange
    const payload = { httpStatus: 200, text: '{"status":"success","data":{}}' };
    const stdout = bridgeStdout(payload, 'page: 1 (synthetic earnings tab)\nurl: about:blank\n');
    const runner = createBridgeRunner(spawnResolving({ code: 0, stdout, stderr: '' }));

    // Act
    const result = await runner('snippet');

    // Assert
    expect(result).toStrictEqual(payload);
  });

  it('refuses a non-zero exit, quoting stderr', async () => {
    // Arrange
    const spawn = spawnResolving({
      code: 1,
      stdout: '',
      stderr: 'could not connect to the browser on port 9222',
    });
    const runner = createBridgeRunner(spawn);

    // Act
    const outcome = runner('snippet');

    // Assert
    await expect(outcome).rejects.toThrow(/exited/);
    await expect(outcome).rejects.toThrow('could not connect to the browser on port 9222');
  });

  it('refuses output with no result line, quoting what the bridge said', async () => {
    // Arrange
    const stdout = 'error: "No page is currently selected"\ncode: BROWSER_ERROR\n';
    const runner = createBridgeRunner(spawnResolving({ code: 0, stdout, stderr: '' }));

    // Act
    const outcome = runner('snippet');

    // Assert
    await expect(outcome).rejects.toThrow('No page is currently selected');
  });

  it('refuses a result line whose inner string is not JSON, quoting it', async () => {
    // Arrange
    const stdout = `result: ${JSON.stringify('<html>sign in</html>')}\n`;
    const runner = createBridgeRunner(spawnResolving({ code: 0, stdout, stderr: '' }));

    // Act
    const outcome = runner('snippet');

    // Assert
    await expect(outcome).rejects.toThrow(/not JSON/i);
    await expect(outcome).rejects.toThrow('<html>sign in</html>');
  });

  it('refuses a result line whose JSON is not a string, quoting it', async () => {
    // Arrange
    const stdout = 'result: {"httpStatus":200}\n';
    const runner = createBridgeRunner(spawnResolving({ code: 0, stdout, stderr: '' }));

    // Act
    const outcome = runner('snippet');

    // Assert
    await expect(outcome).rejects.toThrow(/not JSON/i);
    await expect(outcome).rejects.toThrow('{"httpStatus":200}');
  });
});

/** A fake page: the keep-headers meta tag (or none) and a recording fetch,
 * so the snippet's JavaScript actually runs instead of being substring-matched. */
interface FakePage {
  calls: {
    url: string;
    init: { method: string; credentials: string; headers: Record<string, string>; body: string };
  }[];
  run: (snippet: string) => Promise<unknown>;
}

function fakePage(
  metaContent: string | null,
  response: { status: number; text: string },
): FakePage {
  const calls: FakePage['calls'] = [];
  const document = {
    getElementById: (id: string) =>
      id === '$__keep-headers__$' && metaContent !== null ? { content: metaContent } : null,
  };
  const fetch = (url: string, init: FakePage['calls'][number]['init']) => {
    calls.push({ url, init });
    return Promise.resolve({ status: response.status, text: () => Promise.resolve(response.text) });
  };
  return {
    calls,
    run: (snippet) =>
      // The bridge invokes the arrow function; so does this.
      (
        new Function('document', 'fetch', `return (${snippet})();`) as (
          d: typeof document,
          f: typeof fetch,
        ) => Promise<unknown>
      )(document, fetch),
  };
}

describe('rpcSnippet', () => {
  it('runs in the page: POSTs the body with the session cookies, the csrf header and the page token read from the meta tag', async () => {
    // Arrange - the meta tag holds JSON with every quote as the six literal
    // characters \u0022, exactly as the earnings app writes it
    const page = fakePage(
      '{\\u0022x-uber-earnings-web\\u0022:\\u0022deadbeefdeadbeefdeadbeefdeadbeef\\u0022}',
      { status: 200, text: '{"status":"success","data":{"ok":true}}' },
    );
    const body = feedPageBody(WEEK, CURSOR);

    // Act
    const returned = await page.run(rpcSnippet('getWebActivityFeed', body));

    // Assert
    expect(page.calls).toHaveLength(1);
    const [call] = page.calls;
    expect(call?.url).toBe('/earnings/api/getWebActivityFeed?localeCode=en');
    expect(call?.init.method).toBe('POST');
    expect(call?.init.credentials).toBe('include');
    expect(call?.init.headers).toStrictEqual({
      'content-type': 'application/json',
      'x-csrf-token': 'x',
      'x-uber-earnings-web': 'deadbeefdeadbeefdeadbeefdeadbeef',
    });
    expect(JSON.parse(call?.init.body ?? '')).toStrictEqual(body);
    expect(returned).toStrictEqual({
      httpStatus: 200,
      text: '{"status":"success","data":{"ok":true}}',
    });
  });

  it('proceeds without the page token when the meta tag is absent', async () => {
    // Arrange
    const page = fakePage(null, { status: 403, text: 'Missing csrf token.' });

    // Act
    const returned = await page.run(rpcSnippet('getTrip', { tripUUID: 'abc' }));

    // Assert - only the two required headers, and the 403 text comes back whole
    expect(page.calls[0]?.init.headers).toStrictEqual({
      'content-type': 'application/json',
      'x-csrf-token': 'x',
    });
    expect(returned).toStrictEqual({
      httpStatus: 403,
      text: 'Missing csrf token.',
    });
  });

  it('embeds a body with quotes, backslashes and line separators byte-exactly', async () => {
    // Arrange
    const page = fakePage(null, { status: 200, text: '{}' });
    const body = { token: 'a"b\\c\u2028d</script>' };

    // Act
    await page.run(rpcSnippet('getStatementPDF', body));

    // Assert
    expect(JSON.parse(page.calls[0]?.init.body ?? '')).toStrictEqual(body);
  });
});

describe('feedPageBody', () => {
  it('asks for the first page with an empty pagination option', () => {
    // Act
    const body = feedPageBody(WEEK, null);

    // Assert
    expect(body).toStrictEqual({
      startDateIso: '2026-06-01',
      endDateIso: '2026-06-08',
      paginationOption: {},
    });
  });

  it('keeps the week dates riding alongside the cursor on later pages', () => {
    // Act
    const body = feedPageBody(WEEK, CURSOR);

    // Assert
    expect(body).toStrictEqual({
      startDateIso: '2026-06-01',
      endDateIso: '2026-06-08',
      paginationOption: { cursor: CURSOR },
    });
  });
});

describe('createEarningsRpc', () => {
  it('fetches a feed page with the feed snippet and returns the parsed page', async () => {
    // Arrange
    const body = await loadBody('feed-page.json');
    const { runner, sleep, rpc } = rpcHarness(rpcResult(body));

    // Act
    const page = await rpc.feedPage(WEEK, null);

    // Assert
    expect(runner).toHaveBeenCalledTimes(1);
    expect(runner).toHaveBeenCalledWith(rpcSnippet('getWebActivityFeed', feedPageBody(WEEK, null)));
    expect(page).toStrictEqual(parseFeedPage(body.data));
    expect(page.pagination.nextCursor).toBe(CURSOR);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('pauses 5 s on a rate-limit failure and retries the identical snippet', async () => {
    // Arrange
    const body = await loadBody('feed-page.json');
    const { runner, sleep, rpc } = rpcHarness(
      rpcResult(failureBody(RATE_LIMIT_MESSAGE)),
      rpcResult(body),
    );

    // Act
    const page = await rpc.feedPage(WEEK, CURSOR);

    // Assert
    expect(runner).toHaveBeenCalledTimes(2);
    expect(runner.mock.calls[1]?.[0]).toBe(runner.mock.calls[0]?.[0]);
    expect(sleptFor(sleep)).toEqual([5000]);
    expect(page.activities).toHaveLength(4);
  });

  it('gives up after 3 rate-limit retries, naming the endpoint, the retry count, and the message', async () => {
    // Arrange
    const { runner, sleep, rpc } = rpcHarness();
    runner.mockResolvedValue(rpcResult(failureBody(RATE_LIMIT_MESSAGE)));

    // Act
    const outcome = rpc.feedPage(WEEK, null);

    // Assert
    await expect(outcome).rejects.toThrow('getWebActivityFeed');
    await expect(outcome).rejects.toThrow(/\b3\b/);
    await expect(outcome).rejects.toThrow(RATE_LIMIT_MESSAGE);
    expect(runner).toHaveBeenCalledTimes(4);
    expect(sleptFor(sleep)).toEqual([5000, 5000, 5000]);
  });

  it('refuses any other failure at once: one call, no pause, the message quoted', async () => {
    // Arrange
    const { runner, sleep, rpc } = rpcHarness(rpcResult(failureBody('Invalid start date')));

    // Act
    const outcome = rpc.feedPage(WEEK, null);

    // Assert
    await expect(outcome).rejects.toThrow('getWebActivityFeed');
    await expect(outcome).rejects.toThrow('Invalid start date');
    expect(runner).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('refuses a response text that is not JSON, naming the HTTP status and quoting the text', async () => {
    // Arrange
    const { runner, rpc } = rpcHarness({ httpStatus: 403, text: 'Missing csrf token.' });

    // Act
    const outcome = rpc.feedPage(WEEK, null);

    // Assert
    await expect(outcome).rejects.toThrow('HTTP 403');
    await expect(outcome).rejects.toThrow('Missing csrf token.');
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it('spaces consecutive feed pages 2 s apart and never pauses before the first', async () => {
    // Arrange
    const body = await loadBody('feed-page.json');
    const { sleep, rpc } = rpcHarness(rpcResult(body), rpcResult(body));

    // Act
    await rpc.feedPage(WEEK, null);
    const sleptBeforeSecond = sleptFor(sleep);
    await rpc.feedPage(WEEK, CURSOR);

    // Assert
    expect(sleptBeforeSecond).toEqual([]);
    expect(sleptFor(sleep)).toEqual([2000]);
  });

  it('sleeps only the remainder of the feed spacing that the clock has not already covered', async () => {
    // Arrange
    const body = await loadBody('feed-page.json');
    const { sleep, advance, rpc } = rpcHarness(rpcResult(body), rpcResult(body), rpcResult(body));

    // Act
    await rpc.feedPage(WEEK, null);
    advance(500);
    await rpc.feedPage(WEEK, CURSOR);
    advance(2000);
    await rpc.feedPage(WEEK, CURSOR);

    // Assert
    expect(sleptFor(sleep)).toEqual([1500]);
  });

  it('spaces consecutive trip cards 3 s apart (1.5 s drew a bot-defense challenge after 28 cards)', async () => {
    // Arrange
    const body = await loadBody('trip-card.json');
    const { sleep, rpc } = rpcHarness(rpcResult(body), rpcResult(body));

    // Act
    await rpc.trip('0a1b2c3d-1111-4222-8333-444455556666');
    await rpc.trip('1b2c3d4e-2222-4333-8444-555566667777');

    // Assert
    expect(sleptFor(sleep)).toEqual([3000]);
  });

  it('refuses a bot-defense challenge at once: one call, no pause, the endpoint, the challenge host and wait-then-resume advice', async () => {
    // Arrange - the HTTP 403 body with no data key; the query is an opaque
    // token. The block clears on its own after a few minutes, so the advice
    // is to wait and re-run, never to pass a challenge in the tab.
    const { runner, sleep, rpc } = rpcHarness(rpcResult(botDefenseBody(), 403));

    // Act
    const outcome = rpc.trip('1b2c3d4e-2222-4333-8444-555566667777');

    // Assert
    await expect(outcome).rejects.toThrow('getTrip');
    await expect(outcome).rejects.toThrow(/bot-defense challenge/i);
    await expect(outcome).rejects.toThrow(/burst of calls/i);
    await expect(outcome).rejects.toThrow(/wait a few minutes/i);
    await expect(outcome).rejects.toThrow(/earnings tab/i);
    await expect(outcome).rejects.toThrow(/run the command again/i);
    await expect(outcome).rejects.toThrow(/resume/i);
    await expect(outcome).rejects.toThrow('def.uber.com');
    const message = await outcome.catch((error: unknown) =>
      error instanceof Error ? error.message : String(error),
    );
    expect(message).not.toContain(CHALLENGE_TOKEN);
    expect(message).not.toContain('from_service');
    expect(message).not.toMatch(/pass the challenge/i);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('refuses a bare failure with no data at once, naming the endpoint', async () => {
    // Arrange
    const { runner, sleep, rpc } = rpcHarness(rpcResult({ status: 'failure' }, 403));

    // Act
    const outcome = rpc.trip('1b2c3d4e-2222-4333-8444-555566667777');

    // Assert
    await expect(outcome).rejects.toThrow('getTrip');
    expect(runner).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('paces feed pages and trip cards independently: a trip right after a page does not wait', async () => {
    // Arrange
    const feed = await loadBody('feed-page.json');
    const trip = await loadBody('trip-card.json');
    const { sleep, rpc } = rpcHarness(rpcResult(feed), rpcResult(trip));

    // Act
    await rpc.feedPage(WEEK, null);
    await rpc.trip('1b2c3d4e-2222-4333-8444-555566667777');

    // Assert
    expect(sleep).not.toHaveBeenCalled();
  });

  it('fetches a trip card by uuid and returns the parsed card', async () => {
    // Arrange
    const body = await loadBody('trip-card.json');
    const { runner, rpc } = rpcHarness(rpcResult(body));

    // Act
    const card = await rpc.trip('abc');

    // Assert
    const snippet = runner.mock.calls[0]?.[0];
    expect(snippet).toBe(rpcSnippet('getTrip', { tripUUID: 'abc' }));
    expect(snippet).toContain('/earnings/api/getTrip?localeCode=en');
    expect(snippet).toContain('{"tripUUID":"abc"}');
    expect(card).toStrictEqual(parseTripCard(body.data));
  });

  it('refuses an invalid trip uuid failure at once with the endpoint and the message', async () => {
    // Arrange
    const { runner, sleep, rpc } = rpcHarness(rpcResult(failureBody('tripUUID is invalid')));

    // Act
    const outcome = rpc.trip('abc');

    // Assert
    await expect(outcome).rejects.toThrow('getTrip');
    await expect(outcome).rejects.toThrow('tripUUID is invalid');
    expect(runner).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('fetches the statement history for a month and returns the parsed list', async () => {
    // Arrange
    const body = await loadBody('statement-history.json');
    const { runner, rpc } = rpcHarness(rpcResult(body));

    // Act
    const history = await rpc.statementHistory(6, 2026);

    // Assert
    const snippet = runner.mock.calls[0]?.[0];
    expect(snippet).toBe(rpcSnippet('getStatementHistory', { month: 6, year: 2026 }));
    expect(snippet).toContain('/earnings/api/getStatementHistory?localeCode=en');
    expect(snippet).toContain('{"month":6,"year":2026}');
    expect(history.statementSummary).toHaveLength(2);
    expect(history.statementSummary[0]?.startAt).toBe('1780300800');
  });

  it('fetches a statement PDF by token and returns the parsed document', async () => {
    // Arrange
    const body = await loadBody('statement-pdf.json');
    const token = 'c3ludGhldGljLXN0YXRlbWVudC10b2tlbi0x';
    const { runner, rpc } = rpcHarness(rpcResult(body));

    // Act
    const pdf = await rpc.statementPdf(token);

    // Assert
    const snippet = runner.mock.calls[0]?.[0];
    expect(snippet).toBe(rpcSnippet('getStatementPDF', { token }));
    expect(snippet).toContain('/earnings/api/getStatementPDF?localeCode=en');
    expect(snippet).toContain(`{"token":"${token}"}`);
    expect(pdf.token).toBe(token);
    expect(pdf.statementPdfBase64.startsWith('JVBERi0')).toBe(true);
  });
});

describe('execFileSpawn', () => {
  it('a missing bridge binary rejects naming the command, not an exit code', async () => {
    // Act
    const outcome = execFileSpawn('no-such-bridge-xyz-uber-agent', ['eval', '--full', '1']);

    // Assert
    await expect(outcome).rejects.toThrow(/could not run/);
    await expect(outcome).rejects.toThrow('chrome-devtools-axi');
  });
});
