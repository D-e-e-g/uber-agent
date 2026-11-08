import { PassThrough, Readable, Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadGoldenSource } from './goldenSource.js';
import {
  ScriptedAdapter,
  answerCall,
  queryCall,
  type ScriptedToolCall,
} from './scriptedAdapter.js';
import { LlmError, type AdapterMessage, type LlmAdapter } from '../../src/llm/adapter.js';
import { buildDataset, type Dataset, type DatasetSource } from '../../src/agent/dataset.js';
import { openQueryDb, type QueryDb, type QueryRow } from '../../src/agent/queryDb.js';
import { totalsOf, type GuardedResult } from '../../src/agent/sampleSize.js';
import type {
  AnswerEnvelope,
  AnswerSample,
  CheckedAnswer,
  ExecutedQuery,
  ThinShare,
  Trust,
} from '../../src/agent/protocol.js';
import {
  carryForward,
  renderAnswer,
  renderDetails,
  runChat,
  type ChatOptions,
  type TurnOutcome,
  UNGROUNDED_LINE,
} from '../../src/agent/chatLoop.js';
import { buildBanner } from '../../src/agent/banner.js';

// The chat session (M4 Task 9, oracle shape in M5 Task 13): the driver types
// a question per line, the harness runs one turn per line, and prints the
// answer the way he reads it - the answer and its trust line, under an
// UNGROUNDED banner when no query backs it - and nothing else. `why` is a
// session command, not a turn: it prints the last accepted answer's details
// (caveats, the queries it rests on with the guard's verdict per query, the
// ranking) without a model call and without entering the history. A finished
// turn is carried into the next as the question plus the answer envelope and
// the SQL it cited - never the result rows. A provider failure or a turn that
// runs out of attempts prints one error line, clears what `why` would
// explain, and the session goes on. The startup banner states what was loaded.

const SYSTEM = 'You answer the driver from his own data.';
/** The prompt alone, as the last non-blank line of a session that ended at EOF. */
const PROMPT_ONLY = '> ';
const ZONE_SQL =
  'SELECT dropoff_zone, COUNT(*) AS n FROM runs GROUP BY dropoff_zone ORDER BY n DESC';
const COUNT_SQL = 'SELECT COUNT(*) AS n FROM runs';

const BASE_ANSWER: CheckedAnswer = {
  action: 'answer',
  answer: 'Brooklyn is where most runs end.',
  trust: 'solid',
  missing: null,
  declined: false,
  thinShare: null,
  sample: null,
  caveats: ['most zones are thin'],
  evidence: [],
  ranked: [],
};

/** The default sample of an answer that cites something: the Zone 1 count
 * the fixtures' zone results carry. */
const CITED_SAMPLE: AnswerSample = { n: 10, unit: 'runs', slice: 'Zone 1' };

/** Fixture overrides: the word and share flat, since Partial distributes over
 * the word-share union and would refuse a bare word. */
type AnswerOverrides = Partial<AnswerEnvelope> & { trust?: Trust; thinShare?: ThinShare | null };

function answerOf(overrides: AnswerOverrides): CheckedAnswer {
  const evidence = overrides.evidence ?? BASE_ANSWER.evidence;
  const sample = overrides.sample === undefined && evidence.length > 0 ? CITED_SAMPLE : null;
  // The spread cannot narrow the word-share union; the fixture is trusted to pair them.
  return { ...BASE_ANSWER, sample, ...overrides } as CheckedAnswer;
}

function queryReply(sql: string): ScriptedToolCall {
  return queryCall(sql);
}

/** The sample a scripted answer over the golden store gives by default:
 * 61 is the count of every run, a cell of COUNT_SQL and the n_total of
 * ZONE_SQL alike. */
const GOLDEN_SAMPLE: AnswerSample = { n: 61, unit: 'runs', slice: 'every run' };

function answerReply(overrides: AnswerOverrides): ScriptedToolCall {
  const evidence = overrides.evidence ?? BASE_ANSWER.evidence;
  const sample = overrides.sample === undefined && evidence.length > 0 ? GOLDEN_SAMPLE : null;
  return answerCall({ ...answerOf(overrides), sample, ...overrides });
}

/** The one answer a turn accepts before any query ran: not-in-data, the
 * measurement named, nothing cited (every other first-call answer is
 * refused and sent to query first). */
function answerFromNothing(overrides: AnswerOverrides = {}): ScriptedToolCall {
  return answerReply({
    trust: 'not-in-data',
    missing: 'sessions',
    sample: null,
    evidence: [],
    ...overrides,
  });
}

/** Each element is one line the driver typed; the stream then ends (EOF). */
function inputOf(lines: readonly string[]): Readable {
  return Readable.from(lines.map((line) => `${line}\n`));
}

/** A Writable that keeps everything written to it. */
function outputSink(): { readonly stream: Writable; readonly text: () => string } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
      callback();
    },
  });
  return { stream, text: () => chunks.join('') };
}

function linesOf(text: string): string[] {
  return text.split('\n');
}

function nonBlankLinesOf(text: string): string[] {
  return linesOf(text).filter((line) => line.trim() !== '');
}

function countOf(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

/** 1-based positions from..to, comma-separated, as the evidence line lists thin rows. */
function positions(from: number, to: number): string {
  return Array.from({ length: to - from + 1 }, (_, index) => String(from + index)).join(', ');
}

function callMessages(adapter: ScriptedAdapter, index: number): readonly AdapterMessage[] {
  const call = adapter.calls[index];
  if (call === undefined) throw new Error(`no adapter call ${String(index)}`);
  return call.messages;
}

/** An ok guarded result; columns default to the first row's keys. */
function okGuarded(
  rows: readonly QueryRow[],
  countColumn: 'n' | null,
  thinRows: readonly number[] = [],
  truncated = false,
): GuardedResult {
  return {
    ok: true,
    columns: Object.keys(rows[0] ?? {}),
    rows,
    truncated,
    note: truncated ? 'Showing the first 50 rows of more.' : null,
    countColumn,
    thinRows,
    totals: totalsOf(rows, countColumn, thinRows),
  };
}

function outcomeOf(answer: CheckedAnswer, queries: readonly ExecutedQuery[]): TurnOutcome {
  return {
    answer,
    queries,
    rejectedReplies: 0,
    rejections: [],
    truncatedReplies: 0,
    modelCalls: [],
  };
}

describe('runChat over the golden store', () => {
  let db: QueryDb;

  beforeAll(async () => {
    db = openQueryDb(buildDataset([await loadGoldenSource()]));
  });

  afterAll(() => {
    db.close();
  });

  /** Runs a whole session over the given lines; returns what it printed. */
  async function chat(
    adapter: LlmAdapter,
    lines: readonly string[],
    overrides: Partial<ChatOptions> = {},
  ): Promise<string> {
    const sink = outputSink();
    await runChat({
      adapter,
      db,
      system: SYSTEM,
      input: inputOf(lines),
      output: sink.stream,
      ...overrides,
    });
    return sink.text();
  }

  it('a scripted two-query turn over the golden store prints the answer with its evidence footer and thin-slice caveat', async () => {
    // Arrange: in golden, 25 dropoff-zone groups; rows 1-2 (Brooklyn 17,
    // NULL 10) are thick, rows 3-25 (Astoria 5 first) are thin
    const adapter = new ScriptedAdapter([
      queryReply(ZONE_SQL),
      queryReply(COUNT_SQL),
      answerReply({ evidence: ['q1', 'q2'], ranked: [{ group: 'Brooklyn', n: 17 }] }),
    ]);

    // Act
    const output = await chat(adapter, ['Where do my runs end?'], { startupBanner: 'BANNER' });

    // Assert: the banner first, a prompt before each read (the question, then EOF)
    expect(output.startsWith('BANNER')).toBe(true);
    expect(countOf(output, '> ')).toBe(2);
    expect(adapter.calls).toHaveLength(3);
    expect(adapter.calls.every((call) => call.system === SYSTEM)).toBe(true);

    // Assert: the answer as the driver reads it - the text and the trust
    // line between the two prompts, and nothing else (the details wait for
    // `why`)
    expect(output).not.toContain('UNGROUNDED');
    expect(nonBlankLinesOf(output)).toEqual([
      'BANNER',
      '> Brooklyn is where most runs end.',
      'Trust: solid - 61 runs (every run)',
      '> ',
    ]);
    expect(output).not.toContain('Caveats:');
    expect(output).not.toContain('Evidence:');
    expect(output).not.toContain('Ranked:');
  });

  it("'why' after a turn prints that turn's caveats, evidence and ranking, without a model call and outside the history", async () => {
    // Arrange: the same two-query turn, then `why`, then a third line that
    // starts a new turn so the history can be inspected
    const adapter = new ScriptedAdapter([
      queryReply(ZONE_SQL),
      queryReply(COUNT_SQL),
      answerReply({ evidence: ['q1', 'q2'], ranked: [{ group: 'Brooklyn', n: 17 }] }),
      answerFromNothing({ answer: 'Second answer.' }),
    ]);

    // Act
    const output = await chat(adapter, ['Where do my runs end?', 'why', 'And again?']);

    // Assert: `why` cost no call; the details print after the second prompt
    expect(adapter.calls).toHaveLength(4);
    const lines = linesOf(output);
    const trustAt = lines.findIndex((line) => line === 'Trust: solid - 61 runs (every run)');
    expect(trustAt).toBeGreaterThan(-1);
    const details = lines.slice(trustAt + 1);
    expect(details[0]).toBe('> Caveats:');
    expect(details).toContain('- most zones are thin');
    expect(details).toContain('Evidence:');
    expect(details).toContain(`q1 (25 rows, thin: ${positions(3, 25)}): ${ZONE_SQL}`);
    expect(details).toContain(`q2 (1 row): ${COUNT_SQL}`);
    expect(details).toContain('Ranked:');
    expect(details).toContain('- Brooklyn (n 17)');
    const secondAt = details.findIndex((line) => line.endsWith('Second answer.'));
    expect(secondAt).toBeGreaterThan(-1);
    expect(details.indexOf('- Brooklyn (n 17)')).toBeLessThan(secondAt);

    // Assert: the next turn's history holds the question and the answer, never `why`
    const nextTurn = callMessages(adapter, 3);
    expect(nextTurn).toHaveLength(3);
    expect(nextTurn[0]).toEqual({ role: 'user', text: 'Where do my runs end?' });
    expect(nextTurn[2]).toEqual({ role: 'user', text: 'And again?' });
    expect(nextTurn.some((message) => message.text.trim() === 'why')).toBe(false);
  });

  it("'why' before any answer prints one line and never calls the model", async () => {
    // Arrange
    const adapter = new ScriptedAdapter([]);

    // Act
    const output = await chat(adapter, ['why']);

    // Assert
    expect(adapter.calls).toHaveLength(0);
    expect(nonBlankLinesOf(output)).toEqual([
      '> nothing to explain: no answer in this session yet',
      '> ',
    ]);
  });

  it("'why' after a turn that errored prints that the last question got no answer; a later answer makes it work again", async () => {
    // Arrange: a good turn, a provider error, `why`, then a good turn and `why`
    const adapter = new ScriptedAdapter([
      queryReply(COUNT_SQL),
      answerReply({ answer: 'First.', evidence: ['q1'], caveats: ['first caveat'] }),
      new LlmError('api', 'xAI is down'),
      answerFromNothing({ answer: 'Third.', caveats: ['third caveat'] }),
    ]);

    // Act
    const output = await chat(adapter, ['First?', 'Second?', 'why', 'Third?', 'why']);

    // Assert: the error cleared the first answer; the third answer is explained
    expect(adapter.calls).toHaveLength(4);
    const lines = nonBlankLinesOf(output);
    const errorAt = lines.findIndex((line) => line.includes('xAI is down'));
    expect(errorAt).toBeGreaterThan(-1);
    expect(lines[errorAt + 1]).toBe('> nothing to explain: the last question got no answer');
    expect(lines).not.toContain('- first caveat');
    expect(lines.slice(-3)).toEqual(['- third caveat', 'Evidence: none', PROMPT_ONLY]);
    expect(lines.indexOf('- third caveat')).toBeGreaterThan(
      lines.findIndex((line) => line.endsWith('Third.')),
    );
  });

  it('an ungrounded answer prints the banner', async () => {
    // Arrange: a query ran, so the answer citing nothing is accepted and flagged
    const adapter = new ScriptedAdapter([queryReply(COUNT_SQL), answerReply({ evidence: [] })]);

    // Act
    const output = await chat(adapter, ['Where do my runs end?']);

    // Assert: nothing but the prompt comes before the UNGROUNDED line, and
    // the answer text follows it
    const bannerAt = output.indexOf(UNGROUNDED_LINE);
    expect(bannerAt).toBeGreaterThan(-1);
    expect(output.slice(0, bannerAt)).toMatch(/^(?:> |\s)*$/);
    const lines = linesOf(output);
    const bannerLine = lines.findIndex((line) => line.endsWith(UNGROUNDED_LINE));
    expect(lines[bannerLine + 1]).toBe('Brooklyn is where most runs end.');
    expect(lines[bannerLine + 2]).toBe('Trust: no call - nothing cited');
    expect(lines[bannerLine + 3]).toBe('> ');
    expect(output).not.toMatch(/^q\d+ /m);
    expect(output).not.toContain('Evidence:');
  });

  it("on a second scripted turn the adapter receives the first turn's question and answer, and a fresh session receives neither", async () => {
    // Arrange: turn 1 answers from nothing (not-in-data, the one answer
    // accepted without a query); turn 2 runs one query (q1: turn 1 ran
    // none) and cites it; turn 3 again answers from nothing
    const answerA = 'Answer A: no query needed.';
    const answerB = 'Answer B: 61 runs in all.';
    const answerC = 'Answer C: done.';
    const questions = ['Question one?', 'Question two?', 'Question three?'];
    const adapter = new ScriptedAdapter([
      answerFromNothing({ answer: answerA }),
      queryReply(COUNT_SQL),
      answerReply({ answer: answerB, evidence: ['q1'] }),
      answerFromNothing({ answer: answerC }),
    ]);

    // Act
    const output = await chat(adapter, questions);

    // Assert: turn 2 opens on turn 1's question and answer, then its own question
    expect(adapter.calls).toHaveLength(4);
    const turnTwo = callMessages(adapter, 1);
    expect(turnTwo).toHaveLength(3);
    expect(turnTwo[0]).toEqual({ role: 'user', text: questions[0] });
    expect(turnTwo[1]?.role).toBe('assistant');
    expect(turnTwo[1]?.text).toContain(answerA);
    expect(turnTwo[1]?.text).not.toMatch(/^q\d+: /m);
    expect(turnTwo[2]).toEqual({ role: 'user', text: questions[1] });

    // Assert: turn 3 carries turn 2's cited SQL, never its result rows or
    // its in-turn tool traffic
    const turnThree = callMessages(adapter, 3);
    expect(turnThree).toHaveLength(5);
    expect(turnThree[3]?.role).toBe('assistant');
    expect(turnThree[3]?.text).toContain(answerB);
    expect(turnThree[3]?.text).toContain(`q1: ${COUNT_SQL}`);
    expect(turnThree[3]?.text).not.toContain('"rows"');
    expect(turnThree[4]).toEqual({ role: 'user', text: questions[2] });
    // Assert: the chat printed the answers only; the evidence waits for `why`
    expect(output).toContain(answerB);
    expect(output).not.toContain(`q1 (1 row): ${COUNT_SQL}`);

    // Act: a fresh session
    const fresh = new ScriptedAdapter([answerFromNothing()]);
    await chat(fresh, ['A new question?']);

    // Assert: it starts from nothing
    expect(callMessages(fresh, 0)).toEqual([{ role: 'user', text: 'A new question?' }]);
  });

  it('query ids continue across turns: turn 2 after a one-query turn 1 runs q2', async () => {
    // Arrange: `why` after each turn shows the id the turn ran
    const adapter = new ScriptedAdapter([
      queryReply(COUNT_SQL),
      answerReply({ answer: 'First.', evidence: ['q1'] }),
      queryReply(COUNT_SQL),
      answerReply({ answer: 'Second.', evidence: ['q2'] }),
    ]);

    // Act
    const output = await chat(adapter, ['How many runs?', 'why', 'And again?', 'why']);

    // Assert: turn 2's answer citing q2 was accepted on its first reply
    expect(adapter.calls).toHaveLength(4);
    const lines = linesOf(output);
    expect(lines).toContain(`q1 (1 row): ${COUNT_SQL}`);
    expect(lines).toContain(`q2 (1 row): ${COUNT_SQL}`);
    expect(output).toContain('Second.');
    expect(output).not.toContain('error:');
  });

  it('a provider error is printed and the loop survives', async () => {
    // Arrange
    const adapter = new ScriptedAdapter([
      new LlmError('api', 'xAI is down'),
      answerFromNothing({ answer: 'Back up: Brooklyn.' }),
    ]);

    // Act
    const output = await chat(adapter, ['First try?', 'Second try?']);

    // Assert: one error line, then the next turn's answer
    expect(adapter.calls).toHaveLength(2);
    expect(output).toMatch(/(?:^|> )error: .*xAI is down/m);
    expect(output.indexOf('xAI is down')).toBeLessThan(output.indexOf('Back up: Brooklyn.'));
  });

  it('a turn out of attempts is printed as an error and the loop survives', async () => {
    // Arrange: three malformed replies exhaust turn 1 (3 attempts)
    const adapter = new ScriptedAdapter([
      'garbage',
      'garbage',
      'garbage',
      answerFromNothing({ answer: 'Later answer.' }),
    ]);

    // Act
    const output = await chat(adapter, ['First try?', 'Second try?']);

    // Assert
    expect(adapter.calls).toHaveLength(4);
    expect(output).toMatch(/(?:^|> )error: .*3 attempts/m);
    expect(output.indexOf('3 attempts')).toBeLessThan(output.indexOf('Later answer.'));
  });

  it("'exit' ends the session before later lines", async () => {
    // Arrange
    const adapter = new ScriptedAdapter([answerFromNothing()]);

    // Act
    const output = await chat(adapter, ['exit', 'never asked']);

    // Assert
    expect(adapter.calls).toHaveLength(0);
    expect(countOf(output, '> ')).toBe(1);
  });

  it('a blank line is not a turn', async () => {
    // Arrange
    const adapter = new ScriptedAdapter([answerFromNothing()]);

    // Act
    await chat(adapter, ['', '   ', 'A real question?']);

    // Assert
    expect(adapter.calls).toHaveLength(1);
    expect(callMessages(adapter, 0)).toEqual([{ role: 'user', text: 'A real question?' }]);
  });
});

describe('runChat: an unexpected error releases the input', () => {
  it('rejects instead of hanging, and leaves the input paused, when a turn throws something it does not report', async () => {
    // Arrange: a never-ending input and an adapter that fails outside the reported kinds
    const input = new PassThrough();
    const sink = outputSink();
    const adapter: LlmAdapter = {
      complete: () => Promise.reject(new Error('boom')),
      completeWithTools: () => Promise.reject(new Error('boom')),
    };
    const emptyDb = openQueryDb(buildDataset([]));
    input.write('A question?\n');

    // Act + Assert
    try {
      await expect(
        runChat({ adapter, db: emptyDb, system: SYSTEM, input, output: sink.stream }),
      ).rejects.toThrow('boom');
      expect(input.isPaused()).toBe(true);
    } finally {
      emptyDb.close();
    }
  });
});

describe('renderAnswer', () => {
  it('strips control characters from model text before it reaches the terminal', () => {
    const rendered = renderAnswer(
      outcomeOf(answerOf({ answer: '\u001b[31mred\u001b[0m answer', evidence: [] }), []),
    );

    expect(rendered).not.toContain('\u001b');
    expect(nonBlankLinesOf(rendered)).toContain('[31mred[0m answer');
  });

  it('prints the answer text and the trust line with the thin share and the sample size, and nothing else', () => {
    // Arrange: a cautious call off two zones, one of them thin
    const outcome = outcomeOf(
      answerOf({
        answer: 'Zone 1 leads.',
        trust: 'partly thin',
        thinShare: { thin: 1, of: 2 },
        sample: { n: 10, unit: 'runs', slice: 'Zone 1' },
        caveats: ['one week', 'zones are coarse'],
        evidence: ['q1'],
        ranked: [{ group: 'Zone 1', n: 10 }],
      }),
      [
        {
          id: 'q1',
          sql: ZONE_SQL,
          result: okGuarded(
            [
              { dropoff_zone: 'Zone 1', n: 10 },
              { dropoff_zone: 'Zone 2', n: 3 },
            ],
            'n',
            [1],
          ),
        },
      ],
    );

    // Act
    const rendered = renderAnswer(outcome);

    // Assert
    expect(nonBlankLinesOf(rendered)).toEqual([
      'Zone 1 leads.',
      'Trust: partly thin: 1 of 2 - 10 runs (Zone 1)',
    ]);
  });

  it('keeps the newlines of a multi-paragraph answer', () => {
    // Act
    const rendered = renderAnswer(
      outcomeOf(answerOf({ answer: 'Line one.\nLine two.', evidence: ['q1'] }), [
        { id: 'q1', sql: COUNT_SQL, result: okGuarded([{ n: 61 }], 'n') },
      ]),
    );

    // Assert
    expect(nonBlankLinesOf(rendered)).toEqual([
      'Line one.',
      'Line two.',
      'Trust: solid - 10 runs (Zone 1)',
    ]);
  });

  it('opens an answer with no evidence with the UNGROUNDED line, then the answer text and the trust line', () => {
    // Act
    // Act: nothing cited computes no call
    const rendered = renderAnswer(outcomeOf(answerOf({ trust: 'no call', evidence: [] }), []));

    // Assert
    expect(nonBlankLinesOf(rendered)).toEqual([
      UNGROUNDED_LINE,
      'Brooklyn is where most runs end.',
      'Trust: no call - nothing cited',
    ]);
    expect(rendered).not.toContain('Caveats');
    expect(rendered).not.toContain('Evidence');
  });

  it('unit: a not-in-data answer with no evidence is the one honest ungrounded answer and gets no UNGROUNDED line; a thin one still does', () => {
    // Arrange
    const notInData = answerOf({ trust: 'not-in-data', missing: 'sessions', evidence: [] });
    const thin = answerOf({ trust: 'partly thin', evidence: [] });

    // Act
    const renderedNotInData = renderAnswer(outcomeOf(notInData, []));
    const renderedThin = renderAnswer(outcomeOf(thin, []));

    // Assert: not-in-data opens on the answer text, no banner anywhere
    expect(nonBlankLinesOf(renderedNotInData)).toEqual([
      'Brooklyn is where most runs end.',
      'Trust: not-in-data - nothing cited',
      'Not in the data: session boundaries within a day',
    ]);
    expect(renderedNotInData).not.toContain('UNGROUNDED');

    // Assert: thin without evidence still opens on the banner
    expect(nonBlankLinesOf(renderedThin)[0]).toBe(UNGROUNDED_LINE);
  });
});

describe('renderDetails', () => {
  it('strips control characters from model text before it reaches the terminal', () => {
    const rendered = renderDetails(
      outcomeOf(answerOf({ caveats: ['\u001b[31mred\u001b[0m caveat'], evidence: [] }), []),
    );

    expect(rendered).not.toContain('\u001b');
    expect(nonBlankLinesOf(rendered)).toContain('- [31mred[0m caveat');
  });

  const THIN_SQL = 'SELECT dropoff_zone, COUNT(*) AS n FROM runs GROUP BY dropoff_zone';
  const TRUNCATED_SQL = 'SELECT *\nFROM runs';
  const tenRows: QueryRow[] = Array.from({ length: 10 }, (_, index) => ({
    dropoff_zone: `Zone ${String(index + 1)}`,
    n: 10 - index,
  }));
  const fiftyRows: QueryRow[] = Array.from({ length: 50 }, (_, index) => ({ run_id: index + 1 }));
  const q1: ExecutedQuery = { id: 'q1', sql: THIN_SQL, result: okGuarded(tenRows, 'n', [3, 4]) };
  const q2: ExecutedQuery = {
    id: 'q2',
    sql: TRUNCATED_SQL,
    result: okGuarded(fiftyRows, null, [], true),
  };

  it('prints the caveats, the cited queries with their guard verdicts, and the ranking, in that order - never the answer text or the trust line', () => {
    // Arrange
    const outcome = outcomeOf(
      answerOf({
        answer: 'Zone 1 leads.',
        trust: 'partly thin',
        sample: { n: 10, unit: 'runs', slice: 'Zone 1' },
        caveats: ['one week', 'zones are coarse'],
        evidence: ['q1', 'q2'],
        ranked: [{ group: null, n: 10 }],
      }),
      [q1, q2],
    );

    // Act
    const rendered = renderDetails(outcome);

    // Assert
    expect(nonBlankLinesOf(rendered)).toEqual([
      'Caveats:',
      '- one week',
      '- zones are coarse',
      'Evidence:',
      `q1 (10 rows, thin: 4, 5): ${THIN_SQL}`,
      'q2 (50 rows, truncated): SELECT * FROM runs',
      'Ranked:',
      '- not known (NULL) (n 10)',
    ]);
    expect(rendered).not.toContain('Zone 1 leads.');
    expect(rendered).not.toContain('Trust:');
  });

  it('lists only the cited queries, in evidence order, and no Ranked section when nothing is ranked', () => {
    // Arrange
    const outcome = outcomeOf(answerOf({ evidence: ['q2'], ranked: [] }), [q1, q2]);

    // Act
    const rendered = renderDetails(outcome);

    // Assert
    const lines = nonBlankLinesOf(rendered);
    expect(lines).toContain('q2 (50 rows, truncated): SELECT * FROM runs');
    expect(lines.some((line) => line.startsWith('q1 '))).toBe(false);
    expect(rendered).not.toContain('Ranked:');
  });

  it('renders an empty caveats list as "Caveats: none" and no evidence as "Evidence: none"', () => {
    // Act
    const rendered = renderDetails(outcomeOf(answerOf({ caveats: [], evidence: [] }), [q1]));

    // Assert
    expect(nonBlankLinesOf(rendered)).toEqual(['Caveats: none', 'Evidence: none']);
    expect(rendered).not.toMatch(/^Caveats:$/m);
  });

  it('renders a cited query that failed as "<id> failed: <message>"', () => {
    // Arrange: cannot pass checkAnswer, but the renderer must not hide it
    const failed: ExecutedQuery = {
      id: 'q3',
      sql: 'SELECT nope FROM runs',
      result: { ok: false, kind: 'sql-error', message: 'no such column: nope' },
    };

    // Act
    const rendered = renderDetails(outcomeOf(answerOf({ evidence: ['q3'] }), [failed]));

    // Assert
    expect(nonBlankLinesOf(rendered)).toContain('q3 failed: no such column: nope');
  });
});

describe('carryForward', () => {
  const rows: QueryRow[] = [
    { dropoff_zone: 'Zzyzx', n: 7 },
    { dropoff_zone: 'Rowonly Heights', n: 5 },
  ];
  const cited: ExecutedQuery = { id: 'q1', sql: ZONE_SQL, result: okGuarded(rows, 'n') };
  const uncited: ExecutedQuery = { id: 'q2', sql: COUNT_SQL, result: okGuarded([{ n: 61 }], 'n') };

  it('carries the question, then the answer as prose with its trust line and the cited SQL - never the result rows, never an envelope', () => {
    // Arrange
    const answer = answerOf({ evidence: ['q1'], ranked: [{ group: 'Zzyzx', n: 7 }] });

    // Act
    const carried = carryForward('Where do my runs end?', outcomeOf(answer, [cited, uncited]));

    // Assert
    expect(carried).toHaveLength(2);
    expect(carried[0]).toEqual({ role: 'user', text: 'Where do my runs end?' });
    expect(carried[1]?.role).toBe('assistant');
    const text = carried[1]?.text ?? '';
    const [prose = '', ...queryLines] = text.split('\n\n');
    expect(prose.split('\n')).toEqual([answer.answer, 'Trust: solid - 10 runs (Zone 1)']);
    expect(queryLines.join('\n\n').split('\n')).toEqual([`q1: ${ZONE_SQL}`]);
    expect(text).not.toContain('{');
    expect(text).not.toContain('"rows"');
    expect(text).not.toContain(COUNT_SQL);
    expect(text).not.toContain('Rowonly');
  });

  it('carries no query lines for an answer that cites nothing', () => {
    // Arrange
    const answer = answerOf({ evidence: [] });

    // Act
    const carried = carryForward('Anything?', outcomeOf(answer, [uncited]));

    // Assert
    const text = carried[1]?.text ?? '';
    expect(text.split('\n')[0]).toBe(answer.answer);
    expect(text).not.toMatch(/^q\d+: /m);
  });
});

describe('buildBanner', () => {
  let golden: DatasetSource;
  let dataset: Dataset;

  beforeAll(async () => {
    golden = await loadGoldenSource();
    dataset = buildDataset([golden]);
  });

  it('states what the golden week holds, one fact per line', () => {
    // Act
    const banner = buildBanner({ labels: ['golden'], dataset });

    // Assert: 48 completed + 12 driver cancels + 1 paid customer cancel; 24
    // distinct dropoff zones, 10 runs (the cancels' "Unknown") with none
    expect(nonBlankLinesOf(banner)).toEqual([
      'Loaded: golden',
      'Runs: 61 (48 completed, 13 cancels)',
      'Worked days: 6, 2026-06-02 to 2026-06-07',
      'Weeks: 1',
      'Zones: 24 distinct; 10 runs with no dropoff zone (the app printed Unknown, or the address could not be read)',
      'Unreadable dropoff addresses: 0 (not Unknown, yet no zone read: an address shape the reader has not seen)',
      'Unverified dropoff zones: 0 (a locality never seen before, reported but never recommended; add it to KNOWN_NEIGHBORHOODS once checked)',
      'Weather: 0 runs without weather',
    ]);
  });

  it('states zeros for an empty dataset', () => {
    // Act
    const banner = buildBanner({ labels: ['empty'], dataset: buildDataset([]) });

    // Assert
    expect(nonBlankLinesOf(banner)).toEqual([
      'Loaded: empty',
      'Runs: 0 (0 completed, 0 cancels)',
      'Worked days: 0, no days',
      'Weeks: 0',
      'Zones: 0 distinct; 0 runs with no dropoff zone (the app printed Unknown, or the address could not be read)',
      'Unreadable dropoff addresses: 0 (not Unknown, yet no zone read: an address shape the reader has not seen)',
      'Unverified dropoff zones: 0 (a locality never seen before, reported but never recommended; add it to KNOWN_NEIGHBORHOODS once checked)',
      'Weather: 0 runs without weather',
    ]);
  });

  it('reads worked days from the runs when no day summaries are stored, and lists every label', () => {
    // Arrange: golden's runs alone - no day or week summaries, no weather
    const runsOnly = buildDataset([
      { label: 'golden', store: { ...golden.store, days: [], weeks: [] }, weather: [] },
    ]);

    // Act
    const banner = buildBanner({ labels: ['data', 'golden'], dataset: runsOnly });

    // Assert
    const lines = nonBlankLinesOf(banner);
    expect(lines).toContain('Loaded: data, golden');
    expect(lines).toContain('Worked days: 6, 2026-06-02 to 2026-06-07');
    expect(lines).toContain('Weeks: 0');
    expect(lines).toContain('Weather: 61 runs without weather');
  });
});
