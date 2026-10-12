import { PassThrough, Readable, Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadGoldenSource } from './goldenSource.js';
import { LlmError, type AdapterMessage, type LlmAdapter } from '../../src/llm/adapter.js';
import { buildDataset, type Dataset, type DatasetSource } from '../../src/agent/dataset.js';
import { openQueryDb, type QueryDb, type QueryRow } from '../../src/agent/queryDb.js';
import type { GuardedResult } from '../../src/agent/sampleSize.js';
import type { AnswerEnvelope, ExecutedQuery } from '../../src/agent/protocol.js';
import {
  carryForward,
  renderAnswer,
  runChat,
  type ChatOptions,
  type TurnOutcome,
  UNGROUNDED_LINE,
} from '../../src/agent/chatLoop.js';
import { buildBanner } from '../../src/agent/banner.js';

// The chat session (M4 Task 9): the driver types a question per line, the
// harness runs one turn per line, and prints the answer the way he reads it -
// the answer, its sample size, its caveats, and the queries it rests on
// (with the guard's verdict per query), under an UNGROUNDED banner when no
// query backs it. A finished turn is carried into the next as the question
// plus the answer envelope and the SQL it cited - never the result rows. A
// provider failure or a turn that runs out of attempts prints one error line
// and the session goes on. The startup banner states what was loaded.

// Adapter double: replays a script of replies (an Error entry rejects that
// call) and records every call.
class ScriptedAdapter implements LlmAdapter {
  readonly calls: { system: string; messages: readonly AdapterMessage[] }[] = [];

  constructor(private readonly responses: readonly (string | Error)[]) {}

  complete(system: string, messages: readonly AdapterMessage[]): Promise<string> {
    this.calls.push({ system, messages: [...messages] });
    const reply = this.responses[this.calls.length - 1];
    if (reply === undefined) {
      return Promise.reject(new Error('scripted adapter ran out of replies'));
    }
    return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply);
  }
}

const SYSTEM = 'You answer the driver from his own data.';
const ZONE_SQL =
  'SELECT dropoff_zone, COUNT(*) AS n FROM runs GROUP BY dropoff_zone ORDER BY n DESC';
const COUNT_SQL = 'SELECT COUNT(*) AS n FROM runs';

const BASE_ANSWER: AnswerEnvelope = {
  action: 'answer',
  answer: 'Brooklyn is where most runs end.',
  trust: 'solid',
  sampleSize: '61 runs over 6 days',
  caveats: ['most zones are thin'],
  evidence: [],
  ranked: [],
};

function answerOf(overrides: Partial<AnswerEnvelope>): AnswerEnvelope {
  return { ...BASE_ANSWER, ...overrides };
}

function queryReply(sql: string): string {
  return JSON.stringify({ action: 'query', sql });
}

function answerReply(overrides: Partial<AnswerEnvelope>): string {
  return JSON.stringify(answerOf(overrides));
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
  };
}

function outcomeOf(answer: AnswerEnvelope, queries: readonly ExecutedQuery[]): TurnOutcome {
  return { answer, queries, rejectedReplies: 0 };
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
    // Arrange: in golden, 25 dropoff-zone groups; rows 1-3 (Brooklyn 17,
    // NULL 10, Astoria 5) are thick, rows 4-25 are thin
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

    // Assert: the answer as the driver reads it
    const lines = linesOf(output);
    expect(output).toContain('Brooklyn is where most runs end.');
    expect(lines).toContain('Trust: solid - 61 runs over 6 days');
    expect(output).not.toContain('Sample size:');
    expect(lines).toContain('- most zones are thin');
    expect(lines).toContain('Evidence:');
    expect(lines).toContain(`q1 (25 rows, thin: ${positions(4, 25)}): ${ZONE_SQL}`);
    expect(lines).toContain(`q2 (1 row): ${COUNT_SQL}`);
    expect(lines).toContain('Ranked:');
    expect(lines).toContain('- Brooklyn (n 17)');
    expect(output).not.toContain('UNGROUNDED');
  });

  it('an ungrounded answer prints the banner', async () => {
    // Arrange
    const adapter = new ScriptedAdapter([answerReply({ evidence: [] })]);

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
    expect(output).not.toMatch(/^q\d+ /m);
  });

  it("on a second scripted turn the adapter receives the first turn's question and answer, and a fresh session receives neither", async () => {
    // Arrange: turn 1 answers from nothing; turn 2 runs one query (q1: turn 1
    // ran none) and cites it; turn 3 just answers
    const answerA = 'Answer A: no query needed.';
    const answerB = 'Answer B: 61 runs in all.';
    const answerC = 'Answer C: done.';
    const questions = ['Question one?', 'Question two?', 'Question three?'];
    const adapter = new ScriptedAdapter([
      answerReply({ answer: answerA, evidence: [] }),
      queryReply(COUNT_SQL),
      answerReply({ answer: answerB, evidence: ['q1'] }),
      answerReply({ answer: answerC, evidence: [] }),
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
    expect(linesOf(output)).toContain(`q1 (1 row): ${COUNT_SQL}`);

    // Act: a fresh session
    const fresh = new ScriptedAdapter([answerReply({ evidence: [] })]);
    await chat(fresh, ['A new question?']);

    // Assert: it starts from nothing
    expect(callMessages(fresh, 0)).toEqual([{ role: 'user', text: 'A new question?' }]);
  });

  it('query ids continue across turns: turn 2 after a one-query turn 1 runs q2', async () => {
    // Arrange
    const adapter = new ScriptedAdapter([
      queryReply(COUNT_SQL),
      answerReply({ answer: 'First.', evidence: ['q1'] }),
      queryReply(COUNT_SQL),
      answerReply({ answer: 'Second.', evidence: ['q2'] }),
    ]);

    // Act
    const output = await chat(adapter, ['How many runs?', 'And again?']);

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
      answerReply({ answer: 'Back up: Brooklyn.', evidence: [] }),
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
      answerReply({ answer: 'Later answer.', evidence: [] }),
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
    const adapter = new ScriptedAdapter([answerReply({ evidence: [] })]);

    // Act
    const output = await chat(adapter, ['exit', 'never asked']);

    // Assert
    expect(adapter.calls).toHaveLength(0);
    expect(countOf(output, '> ')).toBe(1);
  });

  it('a blank line is not a turn', async () => {
    // Arrange
    const adapter = new ScriptedAdapter([answerReply({ evidence: [] })]);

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
    const adapter: LlmAdapter = { complete: () => Promise.reject(new Error('boom')) };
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

  it('prints the answer, the trust line with the sample size, caveats, the cited queries with their guard verdicts, and the ranking, in that order', () => {
    // Arrange
    const outcome = outcomeOf(
      answerOf({
        answer: 'Zone 1 leads.',
        trust: 'thin',
        sampleSize: '60 runs',
        caveats: ['one week', 'zones are coarse'],
        evidence: ['q1', 'q2'],
        ranked: [{ group: null, n: 10 }],
      }),
      [q1, q2],
    );

    // Act
    const rendered = renderAnswer(outcome);

    // Assert
    expect(nonBlankLinesOf(rendered)).toEqual([
      'Zone 1 leads.',
      'Trust: thin - 60 runs',
      'Caveats:',
      '- one week',
      '- zones are coarse',
      'Evidence:',
      `q1 (10 rows, thin: 4, 5): ${THIN_SQL}`,
      'q2 (50 rows, truncated): SELECT * FROM runs',
      'Ranked:',
      '- not known (NULL) (n 10)',
    ]);
  });

  it('lists only the cited queries, in evidence order, and no Ranked section when nothing is ranked', () => {
    // Arrange
    const outcome = outcomeOf(answerOf({ evidence: ['q2'], ranked: [] }), [q1, q2]);

    // Act
    const rendered = renderAnswer(outcome);

    // Assert
    const lines = nonBlankLinesOf(rendered);
    expect(lines).toContain('q2 (50 rows, truncated): SELECT * FROM runs');
    expect(lines.some((line) => line.startsWith('q1 '))).toBe(false);
    expect(rendered).not.toContain('Ranked:');
  });

  it('renders an empty caveats list as "Caveats: none"', () => {
    // Act
    const rendered = renderAnswer(outcomeOf(answerOf({ caveats: [], evidence: ['q1'] }), [q1]));

    // Assert
    expect(nonBlankLinesOf(rendered)).toContain('Caveats: none');
    expect(rendered).not.toMatch(/^Caveats:$/m);
  });

  it('opens an answer with no evidence with the UNGROUNDED line, then the answer text', () => {
    // Act
    const rendered = renderAnswer(outcomeOf(answerOf({ evidence: [] }), []));

    // Assert
    const lines = nonBlankLinesOf(rendered);
    expect(lines[0]).toBe(UNGROUNDED_LINE);
    expect(lines[1]).toBe('Brooklyn is where most runs end.');
    expect(rendered).not.toMatch(/^q\d+ /m);
  });

  it('unit: a not-in-data answer with no evidence is the one honest ungrounded answer and gets no UNGROUNDED line; a thin one still does', () => {
    // Arrange
    const notInData = answerOf({ trust: 'not-in-data', sampleSize: 'no rows', evidence: [] });
    const thin = answerOf({ trust: 'thin', evidence: [] });

    // Act
    const renderedNotInData = renderAnswer(outcomeOf(notInData, []));
    const renderedThin = renderAnswer(outcomeOf(thin, []));

    // Assert: not-in-data opens on the answer text, no banner anywhere
    const notInDataLines = nonBlankLinesOf(renderedNotInData);
    expect(notInDataLines[0]).toBe('Brooklyn is where most runs end.');
    expect(notInDataLines[1]).toBe('Trust: not-in-data - no rows');
    expect(renderedNotInData).not.toContain('UNGROUNDED');

    // Assert: thin without evidence still opens on the banner
    expect(nonBlankLinesOf(renderedThin)[0]).toBe(UNGROUNDED_LINE);
  });

  it('renders a cited query that failed as "<id> failed: <message>"', () => {
    // Arrange: cannot pass checkAnswer, but the renderer must not hide it
    const failed: ExecutedQuery = {
      id: 'q3',
      sql: 'SELECT nope FROM runs',
      result: { ok: false, kind: 'sql-error', message: 'no such column: nope' },
    };

    // Act
    const rendered = renderAnswer(outcomeOf(answerOf({ evidence: ['q3'] }), [failed]));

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

  it('carries the question, then the answer envelope and the cited SQL - never the result rows', () => {
    // Arrange
    const answer = answerOf({ evidence: ['q1'], ranked: [{ group: 'Zzyzx', n: 7 }] });

    // Act
    const carried = carryForward('Where do my runs end?', outcomeOf(answer, [cited, uncited]));

    // Assert
    expect(carried).toHaveLength(2);
    expect(carried[0]).toEqual({ role: 'user', text: 'Where do my runs end?' });
    expect(carried[1]?.role).toBe('assistant');
    const text = carried[1]?.text ?? '';
    const [envelopeText = '', ...queryLines] = text.split('\n\n');
    expect(JSON.parse(envelopeText)).toEqual(answer);
    expect(queryLines.join('\n\n').split('\n')).toEqual([`q1: ${ZONE_SQL}`]);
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
    expect(JSON.parse(text.split('\n\n')[0] ?? '')).toEqual(answer);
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
