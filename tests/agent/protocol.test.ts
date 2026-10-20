import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadGoldenSource } from './goldenSource.js';
import { LlmError, type AdapterMessage, type LlmAdapter } from '../../src/llm/adapter.js';
import { buildDataset } from '../../src/agent/dataset.js';
import { openQueryDb, type QueryDb, type QueryRow } from '../../src/agent/queryDb.js';
import type { GuardedResult } from '../../src/agent/sampleSize.js';
import {
  buildRetryFeedback,
  checkAnswer,
  ENVELOPE_CONTRACT,
  parseReply,
  renderToolResult,
  TRUST_WORDS,
  type AnswerEnvelope,
  type ExecutedQuery,
} from '../../src/agent/protocol.js';
import {
  CAP_RETRIES,
  MAX_REJECTED_REPLY_CHARS,
  runTurn,
  TurnError,
  type TurnOptions,
} from '../../src/agent/chatLoop.js';
import { BREAK_GAP_MIN } from '../../src/agent/waitRule.js';

// The tool protocol (M4 Task 7, plan D2): the model proposes, the harness
// decides. Every model reply is one JSON envelope - a `query` (one SQL
// statement for the read-only database) or an `answer` (the reply to the
// driver, with its sample size, caveats, the query ids it rests on, and the
// groups it ranks). The harness runs queries itself and refuses an answer
// that cites a query it never ran or a query that failed, or that ranks a
// group the cited results do not show or the guard marked thin. A refusal
// goes back to the model as feedback, like the extraction retry loop; at the
// attempt limit the turn fails loudly.

// Adapter double: replays a script of responses and records every call.
class ScriptedAdapter implements LlmAdapter {
  readonly calls: { system: string; messages: readonly AdapterMessage[] }[] = [];

  constructor(private readonly responses: readonly string[]) {}

  complete(system: string, messages: readonly AdapterMessage[]): Promise<string> {
    this.calls.push({ system, messages: [...messages] });
    const reply = this.responses[this.calls.length - 1];
    if (reply === undefined) {
      return Promise.reject(new Error('scripted adapter ran out of replies'));
    }
    return Promise.resolve(reply);
  }
}

const ZONE_SQL =
  'SELECT dropoff_zone, COUNT(*) AS n FROM runs GROUP BY dropoff_zone ORDER BY n DESC';
/** The count Q3 should have queried instead of counting its rows. */
const THIN_ZONE_COUNT_SQL =
  "SELECT COUNT(*) AS n FROM (SELECT dropoff_zone FROM runs WHERE status = 'completed' AND duration_min > 0 GROUP BY dropoff_zone HAVING COUNT(*) < 5)";
const COUNT_SQL = 'SELECT COUNT(*) AS n FROM runs';
const FAILING_SQL = 'SELECT nope FROM runs';

const BASE_ANSWER: AnswerEnvelope = {
  action: 'answer',
  answer: 'Brooklyn is where your runs end most often.',
  trust: 'solid',
  sampleSize: 'the cited runs',
  caveats: ['one week'],
  evidence: [],
  ranked: [],
};

function answerOf(overrides: Partial<AnswerEnvelope>): AnswerEnvelope {
  return { ...BASE_ANSWER, ...overrides };
}

function queryReply(sql: string): string {
  return JSON.stringify({ action: 'query', sql });
}

/** The question the fixtures answer; its numbers ground nothing here. */
const QUESTION_TEXT = 'Where do my runs end most often?';

function checkAnswerFor(answer: AnswerEnvelope, executed: readonly ExecutedQuery[]) {
  return checkAnswer(answer, executed, QUESTION_TEXT);
}

function answerReply(overrides: Partial<AnswerEnvelope>): string {
  return JSON.stringify(answerOf(overrides));
}

/** An ok guarded result; columns default to the first row's keys. */
function okGuarded(
  rows: readonly QueryRow[],
  countColumn: 'n' | 'n_days' | null,
  thinRows: readonly number[] = [],
  columns: readonly string[] = Object.keys(rows[0] ?? {}),
): GuardedResult {
  return { ok: true, columns, rows, truncated: false, note: null, countColumn, thinRows };
}

function executed(id: string, result: GuardedResult, sql = ZONE_SQL): ExecutedQuery {
  return { id, sql, result };
}

/** q1: a zone aggregate with one thick group (Brooklyn, 15) and one thin (Astoria, 4). */
const ZONE_Q1 = executed(
  'q1',
  okGuarded(
    [
      { dropoff_zone: 'Brooklyn', n: 15, avg_cents: 1450 },
      { dropoff_zone: 'Astoria', n: 4, avg_cents: 1900 },
    ],
    'n',
    [1],
  ),
);

const FAILED_Q2 = executed(
  'q2',
  { ok: false, kind: 'sql-error', message: 'no such column: nope' },
  FAILING_SQL,
);

function problemsOf(check: ReturnType<typeof checkAnswer>): readonly string[] {
  return check.ok ? [] : check.problems;
}

/** Whether some single problem contains every needle, so each assertion
 * pins one line of feedback rather than the whole list. */
function hasProblem(problems: readonly string[], ...needles: (string | RegExp)[]): boolean {
  return problems.some((problem) =>
    needles.every((needle) =>
      typeof needle === 'string' ? problem.includes(needle) : needle.test(problem),
    ),
  );
}

describe('parseReply', () => {
  it('refuses a reply holding two JSON objects rather than taking the first', () => {
    const parsed = parseReply(`${queryReply(COUNT_SQL)}\n${queryReply(ZONE_SQL)}`);

    expect(parsed.ok).toBe(false);
  });

  it('accepts a bare envelope whose answer text mentions a code fence', () => {
    const parsed = parseReply(answerReply({ answer: 'I ran it in a ```sql fence``` for you.' }));

    expect(parsed.ok).toBe(true);
  });

  const QUERY = { action: 'query', sql: COUNT_SQL };

  it('reads a bare JSON query envelope', () => {
    // Act
    const parsed = parseReply(JSON.stringify(QUERY));

    // Assert
    expect(parsed).toEqual({ ok: true, reply: QUERY });
  });

  it('reads a query envelope inside a ```json fence', () => {
    // Arrange
    const text = ['```json', JSON.stringify(QUERY, null, 2), '```'].join('\n');

    // Act
    const parsed = parseReply(text);

    // Assert
    expect(parsed).toEqual({ ok: true, reply: QUERY });
  });

  it('reads the one JSON object out of surrounding prose', () => {
    // Arrange
    const text = `Sure, here is my query:\n${JSON.stringify(QUERY)}\nI will answer once it runs.`;

    // Act
    const parsed = parseReply(text);

    // Assert
    expect(parsed).toEqual({ ok: true, reply: QUERY });
  });

  it('reads a full answer envelope', () => {
    // Arrange
    const answer = answerOf({ evidence: ['q1'], ranked: [{ group: 'Brooklyn', n: 17 }] });

    // Act
    const parsed = parseReply(JSON.stringify(answer));

    // Assert
    expect(parsed).toEqual({ ok: true, reply: answer });
  });

  it("refuses text that is not JSON with a problem naming JSON and the parser's reason", () => {
    // Act
    const prose = parseReply('<invoke name="query">SELECT 1</invoke>');
    const twoObjects = parseReply(
      '{"action":"query","sql":"SELECT 1"}\n{"action":"query","sql":"SELECT 2"}',
    );

    // Assert
    expect(prose.ok).toBe(false);
    expect(problemsOf(prose)[0]).toMatch(/^reply is not one JSON object \(.+\)$/);
    expect(twoObjects.ok).toBe(false);
    expect(problemsOf(twoObjects)[0]).toMatch(
      /not one JSON object \(.*(?:position|after JSON).*\)/,
    );
  });

  it('refuses an answer missing its fields, naming each missing field', () => {
    // Act
    const parsed = parseReply('{"action":"answer","answer":"x"}');

    // Assert
    expect(parsed.ok).toBe(false);
    const problems = parsed.ok ? [] : parsed.problems;
    for (const field of ['trust', 'sampleSize', 'caveats', 'evidence', 'ranked']) {
      expect(problems.some((problem) => problem.includes(field))).toBe(true);
    }
  });

  it('unit: refuses an answer missing its trust word, naming the field trust', () => {
    // Arrange: a full envelope with trust left out
    const { trust: _omitted, ...withoutTrust } = answerOf({});

    // Act
    const parsed = parseReply(JSON.stringify(withoutTrust));

    // Assert
    expect(parsed.ok).toBe(false);
    expect(hasProblem(parsed.ok ? [] : parsed.problems, 'trust')).toBe(true);
  });

  it('unit: refuses an answer whose trust word is not one of the four, naming the field', () => {
    // Arrange: 'confident' is not a trust word
    const text = JSON.stringify({ ...answerOf({}), trust: 'confident' });

    // Act
    const parsed = parseReply(text);

    // Assert
    expect(parsed.ok).toBe(false);
    expect(hasProblem(parsed.ok ? [] : parsed.problems, 'trust')).toBe(true);
  });

  it('unit: accepts each of the four trust words, solid, thin, too-thin and not-in-data', () => {
    for (const trust of TRUST_WORDS) {
      // Act
      const parsed = parseReply(answerReply({ trust }));

      // Assert
      expect(parsed).toEqual({ ok: true, reply: answerOf({ trust }) });
    }
  });

  it('the envelope contract shows the model the trust field with its four words', () => {
    // Assert: the one placeholder the model copies from
    expect(ENVELOPE_CONTRACT).toContain('"trust":"<solid | thin | too-thin | not-in-data>"');
  });

  it('refuses an envelope with an unknown action', () => {
    // Act
    const parsed = parseReply('{"action":"dance"}');

    // Assert
    expect(parsed.ok).toBe(false);
    expect(parsed.ok ? [] : parsed.problems).not.toHaveLength(0);
  });

  it('refuses a query envelope with empty SQL', () => {
    // Act
    const parsed = parseReply('{"action":"query","sql":""}');

    // Assert
    expect(parsed.ok).toBe(false);
    expect(hasProblem(parsed.ok ? [] : parsed.problems, 'sql')).toBe(true);
  });

  it('refuses a ranked entry with a negative n', () => {
    // Arrange
    const text = answerReply({ ranked: [{ group: 'Brooklyn', n: -1 }] });

    // Act
    const parsed = parseReply(text);

    // Assert
    expect(parsed.ok).toBe(false);
    expect(hasProblem(parsed.ok ? [] : parsed.problems, 'ranked')).toBe(true);
  });
});

describe('checkAnswer: evidence must name queries run this turn', () => {
  it('refuses a ranked entry when the answer cites nothing: nothing backs it', () => {
    const check = checkAnswerFor(
      answerOf({ evidence: [], ranked: [{ group: 'Brooklyn', n: 15 }] }),
      [ZONE_Q1],
    );

    expect(check.ok).toBe(false);
    expect(hasProblem(problemsOf(check), 'Brooklyn', /not in the cited results/)).toBe(true);
  });

  it('lets thin win when the same group and count are thin in one cited result and thick in another', () => {
    // Arrange: 4 is thin as a run count and thick as a day count
    const byRuns = executed('q1', okGuarded([{ day_of_week: 'Fri', n: 4 }], 'n', [0]));
    const byDays = executed(
      'q2',
      okGuarded([{ day_of_week: 'Fri', n_days: 4 }], 'n_days'),
      'SELECT day_of_week, COUNT(*) AS n_days FROM days GROUP BY day_of_week',
    );

    // Act
    const check = checkAnswerFor(
      answerOf({ evidence: ['q2', 'q1'], ranked: [{ group: 'Fri', n: 4 }] }),
      [byRuns, byDays],
    );

    // Assert
    expect(check.ok).toBe(false);
    expect(hasProblem(problemsOf(check), 'Fri', /thin/)).toBe(true);
  });

  it('unit: an answer citing a query id that never ran is refused back to the model', () => {
    // Act
    const check = checkAnswerFor(answerOf({ evidence: ['q1', 'q9'] }), [ZONE_Q1]);

    // Assert
    expect(check.ok).toBe(false);
    expect(hasProblem(problemsOf(check), 'q9', /not run/)).toBe(true);
    expect(hasProblem(problemsOf(check), 'q1')).toBe(false);
  });

  it('refuses an answer citing a query that failed', () => {
    // Act
    const check = checkAnswerFor(answerOf({ evidence: ['q2'] }), [ZONE_Q1, FAILED_Q2]);

    // Assert
    expect(check.ok).toBe(false);
    expect(hasProblem(problemsOf(check), 'q2', /failed/)).toBe(true);
  });

  it('accepts an answer with no evidence once a query ran (ungrounded is flagged by the chat, not refused)', () => {
    // Act
    const check = checkAnswerFor(answerOf({ evidence: [] }), [ZONE_Q1]);

    // Assert
    expect(check).toEqual({ ok: true });
  });

  it('accepts an answer with no evidence when the only query that ran failed', () => {
    // Act
    const check = checkAnswerFor(answerOf({ evidence: [] }), [FAILED_Q2]);

    // Assert
    expect(check).toEqual({ ok: true });
  });

  it('refuses an answer that cites no query when the turn ran none, and sends the model to query first (his ruling of 2026-10-16)', () => {
    // Act: Q7's shape in the second snapshot pass, answered on the first call
    const check = checkAnswerFor(answerOf({ trust: 'too-thin', evidence: [] }), []);

    // Assert
    expect(check.ok).toBe(false);
    const problems = problemsOf(check);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/no query/);
    expect(problems[0]).toMatch(/query first/);
    expect(problems[0]).toMatch(/not-in-data/);
  });

  it('accepts a not-in-data answer that cites nothing before any query ran: the one honest ungrounded answer', () => {
    // Act
    const check = checkAnswerFor(answerOf({ trust: 'not-in-data', evidence: [] }), []);

    // Assert
    expect(check).toEqual({ ok: true });
  });

  it('refuses an answer stating a number no cited cell carries: Q3 counted its own thin rows (his ruling of 2026-10-19)', () => {
    // Arrange: ZONE_Q1 has two rows (n 15 and 4); the model wrote the count of thin zones itself
    const answer = answerOf({
      answer: 'Brooklyn leads with 15 runs. The other 33 zones are thin and not ranked.',
      evidence: ['q1'],
    });

    // Act
    const check = checkAnswerFor(answer, [ZONE_Q1]);

    // Assert: only the hand count is refused, and the feedback says to query it
    expect(check.ok).toBe(false);
    const problems = problemsOf(check);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/states "33"/);
    expect(problems[0]).not.toMatch(/15/);
    expect(problems[0]).toMatch(/COUNT/);
  });

  it('accepts the same count once it is a cell of a cited query', () => {
    // Arrange: one more query counted the thin zones
    const thinCount = executed(
      'q2',
      okGuarded([{ n: 33 }], 'n'),
      'SELECT COUNT(*) AS n FROM (...)',
    );
    const answer = answerOf({
      answer: 'Brooklyn leads with 15 runs. The other 33 zones are thin and not ranked.',
      evidence: ['q1', 'q2'],
    });

    // Act
    const check = checkAnswerFor(answer, [ZONE_Q1, thinCount]);

    // Assert
    expect(check).toEqual({ ok: true });
  });

  it('a hand count in the sample size is refused too, naming the field; the cited n is accepted', () => {
    // Arrange: the trust line prints the sample size to the driver, so it is held to the same rule
    const handCount = answerOf({ sampleSize: '15 runs over 33 zones', evidence: ['q1'] });
    const cited = answerOf({ sampleSize: '15 runs in Brooklyn', evidence: ['q1'] });

    // Act
    const refused = checkAnswerFor(handCount, [ZONE_Q1]);

    // Assert
    expect(problemsOf(refused)).toHaveLength(1);
    expect(problemsOf(refused)[0]).toMatch(/the sample size states "33"/);
    expect(checkAnswerFor(cited, [ZONE_Q1])).toEqual({ ok: true });
  });

  it("the wait rule's break cutoff may be named without a cell (Q8 of the fourth snapshot pass); a minute figure near it may not", () => {
    // Arrange: the wait query cites no 60; the cutoff is the system prompt's own constant
    const waits = executed('q1', okGuarded([{ dropoff_zone: 'Hollis', n: 7, avg_wait: 8.1 }], 'n'));
    const namesRule = answerOf({
      answer: 'Hollis leaves you waiting 8.1 minutes.',
      sampleSize: `7 waits; gaps over ${String(BREAK_GAP_MIN)} minutes left out`,
      evidence: ['q1'],
    });
    const claims = answerOf({ ...namesRule, sampleSize: '7 waits; gaps over 61 minutes left out' });

    const bareValue = answerOf({ ...namesRule, answer: 'Hollis pays about $60 an hour.' });

    // Act + Assert
    expect(checkAnswerFor(namesRule, [waits])).toEqual({ ok: true });
    expect(problemsOf(checkAnswerFor(claims, [waits]))[0]).toMatch(/states "61"/);
    expect(problemsOf(checkAnswerFor(bareValue, [waits]))[0]).toMatch(/states "\$60"/);
  });

  it('a rate rounded to the dime is refused; the cell to the cent is accepted (Q2 of the first snapshot pass)', () => {
    // Arrange
    const rate = executed('q1', okGuarded([{ hour: 17, cents_per_hr: 2623.4, n: 12 }], 'n'));
    const rounded = answerOf({ answer: 'Dinner pays about $26.20/hr.', evidence: ['q1'] });
    const exact = answerOf({ answer: 'Dinner pays $26.23/hr.', evidence: ['q1'] });

    // Act + Assert
    expect(problemsOf(checkAnswerFor(rounded, [rate]))[0]).toMatch(/\$26\.20/);
    expect(checkAnswerFor(exact, [rate])).toEqual({ ok: true });
  });

  it('a number the question itself prints is accepted without a cell', () => {
    // Act
    const check = checkAnswer(
      answerOf({ answer: 'Under $10 the runs pay less.', evidence: ['q1'] }),
      [ZONE_Q1],
      'Are offers under $10 worth taking?',
    );

    // Assert
    expect(check).toEqual({ ok: true });
  });

  it('a number-free not-in-data answer is accepted with no cells at all', () => {
    // Act
    const check = checkAnswerFor(
      answerOf({
        trust: 'not-in-data',
        evidence: [],
        answer: 'The app never records when you log on.',
      }),
      [],
    );

    // Assert
    expect(check).toEqual({ ok: true });
  });

  it('accepts an answer citing only a query that ran and succeeded', () => {
    // Act
    const check = checkAnswerFor(answerOf({ evidence: ['q1'] }), [ZONE_Q1, FAILED_Q2]);

    // Assert
    expect(check).toEqual({ ok: true });
  });
});

describe('checkAnswer: ranked groups must be thick rows of the cited results', () => {
  it('unit: an answer ranking a group the tool marked thin is refused back to the model', () => {
    // Act
    const check = checkAnswerFor(
      answerOf({ evidence: ['q1'], ranked: [{ group: 'Astoria', n: 4 }] }),
      [ZONE_Q1],
    );

    // Assert
    expect(check.ok).toBe(false);
    expect(hasProblem(problemsOf(check), 'Astoria', /thin/)).toBe(true);
  });

  it('accepts ranking a thick group whose label and n match a cited row', () => {
    // Act
    const check = checkAnswerFor(
      answerOf({ evidence: ['q1'], ranked: [{ group: 'Brooklyn', n: 15 }] }),
      [ZONE_Q1],
    );

    // Assert
    expect(check).toEqual({ ok: true });
  });

  it('unit: a ranked entry whose group or n is not in the cited results is refused', () => {
    // Act
    const unknownGroup = checkAnswerFor(
      answerOf({ evidence: ['q1'], ranked: [{ group: 'Queens', n: 15 }] }),
      [ZONE_Q1],
    );
    const wrongN = checkAnswerFor(
      answerOf({ evidence: ['q1'], ranked: [{ group: 'Brooklyn', n: 14 }] }),
      [ZONE_Q1],
    );

    // Assert
    expect(hasProblem(problemsOf(unknownGroup), 'Queens', /not in the cited results/)).toBe(true);
    expect(wrongN.ok).toBe(false);
    expect(hasProblem(problemsOf(wrongN), 'Brooklyn', /not in the cited results/)).toBe(true);
  });

  it('refuses a ranked entry backed only by a query that ran but is not cited', () => {
    // Arrange: q1 holds the Brooklyn row, but the answer cites only q3
    const q3 = executed('q3', okGuarded([{ n: 61 }], 'n'), COUNT_SQL);

    // Act
    const check = checkAnswerFor(
      answerOf({ evidence: ['q3'], ranked: [{ group: 'Brooklyn', n: 15 }] }),
      [ZONE_Q1, q3],
    );

    // Assert
    expect(check.ok).toBe(false);
    expect(hasProblem(problemsOf(check), 'Brooklyn', /not in the cited results/)).toBe(true);
  });

  it('refuses ranking from a plain row listing, which carries no count column', () => {
    // Arrange: a non-aggregate result - the guard set countColumn null
    const listing = executed(
      'q1',
      okGuarded(
        [
          { dropoff_zone: 'Brooklyn', n: 15 },
          { dropoff_zone: 'Astoria', n: 9 },
        ],
        null,
      ),
      'SELECT dropoff_zone, run_id AS n FROM runs',
    );

    // Act
    const check = checkAnswerFor(
      answerOf({ evidence: ['q1'], ranked: [{ group: 'Brooklyn', n: 15 }] }),
      [listing],
    );

    // Assert
    expect(check.ok).toBe(false);
    expect(hasProblem(problemsOf(check), 'Brooklyn')).toBe(true);
  });

  it('accepts ranking the NULL zone as the unknown group when it is thick', () => {
    // Arrange
    const zones = executed(
      'q1',
      okGuarded(
        [
          { dropoff_zone: 'Brooklyn', n: 17 },
          { dropoff_zone: null, n: 10 },
        ],
        'n',
      ),
    );

    // Act
    const check = checkAnswerFor(answerOf({ evidence: ['q1'], ranked: [{ group: null, n: 10 }] }), [
      zones,
    ]);

    // Assert
    expect(check).toEqual({ ok: true });
  });

  it('matches a numeric group label, such as an hour of day', () => {
    // Arrange
    const hours = executed(
      'q1',
      okGuarded([{ start_hour: 17, n: 6, avg_cents: 1500 }], 'n'),
      'SELECT start_hour, COUNT(*) AS n, AVG(total_cents) AS avg_cents FROM runs GROUP BY start_hour',
    );

    // Act
    const check = checkAnswerFor(answerOf({ evidence: ['q1'], ranked: [{ group: 17, n: 6 }] }), [
      hours,
    ]);

    // Assert
    expect(check).toEqual({ ok: true });
  });

  it('reads the group from the first column that is not the count column', () => {
    // Arrange: the count column comes first, the zone second
    const zones = executed(
      'q1',
      okGuarded([{ n: 12, dropoff_zone: 'Brooklyn' }], 'n', [], ['n', 'dropoff_zone']),
      'SELECT COUNT(*) AS n, dropoff_zone FROM runs GROUP BY dropoff_zone',
    );

    // Act
    const check = checkAnswerFor(
      answerOf({ evidence: ['q1'], ranked: [{ group: 'Brooklyn', n: 12 }] }),
      [zones],
    );

    // Assert
    expect(check).toEqual({ ok: true });
  });

  it('reports every problem at once', () => {
    // Act
    const check = checkAnswerFor(
      answerOf({
        evidence: ['q1', 'q9'],
        ranked: [
          { group: 'Astoria', n: 4 },
          { group: 'Queens', n: 15 },
        ],
      }),
      [ZONE_Q1],
    );

    // Assert
    const problems = problemsOf(check);
    expect(hasProblem(problems, 'q9', /not run/)).toBe(true);
    expect(hasProblem(problems, 'Astoria', /thin/)).toBe(true);
    expect(hasProblem(problems, 'Queens', /not in the cited results/)).toBe(true);
  });
});

describe('buildRetryFeedback and renderToolResult', () => {
  it('feedback lists every problem and restates both envelope actions', () => {
    // Arrange
    const problems = ['evidence q9 was not run this turn', 'ranked Astoria is thin'];

    // Act
    const feedback = buildRetryFeedback(problems);

    // Assert
    for (const problem of problems) expect(feedback).toContain(problem);
    expect(feedback).toMatch(/query/);
    expect(feedback).toMatch(/answer/);
  });

  it('renders an ok result as JSON with its id, rows and guard verdict', () => {
    // Act
    const rendered: unknown = JSON.parse(renderToolResult(ZONE_Q1));

    // Assert
    expect(rendered).toMatchObject({
      id: 'q1',
      columns: ['dropoff_zone', 'n', 'avg_cents'],
      rows: [
        { dropoff_zone: 'Brooklyn', n: 15, avg_cents: 1450 },
        { dropoff_zone: 'Astoria', n: 4, avg_cents: 1900 },
      ],
      truncated: false,
      note: null,
      countColumn: 'n',
      thinRowPositions: [2],
    });
  });

  it('renders a failed result as JSON with its id, kind and message', () => {
    // Act
    const rendered: unknown = JSON.parse(renderToolResult(FAILED_Q2));

    // Assert
    expect(rendered).toMatchObject({
      id: 'q2',
      kind: 'sql-error',
      message: 'no such column: nope',
    });
  });
});

describe('runTurn', () => {
  it('lets a provider error propagate unchanged and uncounted, after one call: only a cut reply is asked for again', async () => {
    // Arrange: an adapter that fails the way the xAI client does
    let calls = 0;
    const failing: LlmAdapter = {
      complete: () => {
        calls += 1;
        return Promise.reject(new LlmError('api', 'xAI is down'));
      },
    };

    // Act + Assert
    await expect(runTurn(turn(failing))).rejects.toThrow(LlmError);
    await expect(runTurn(turn(failing))).rejects.toThrow('xAI is down');
    expect(calls).toBe(2);
  });

  it('asks the same call again when the reply was cut at the cap, and counts the cut reply', async () => {
    // Arrange: the first reply hits the provider's cap (a thinking runaway), the retry is the query
    const { adapter, calls } = cutThenScripted(1, [
      queryReply(ZONE_SQL),
      answerReply({ evidence: ['q1'] }),
    ]);

    // Act
    const outcome = await runTurn(turn(adapter));

    // Assert
    expect(outcome.truncatedReplies).toBe(1);
    expect(outcome.rejectedReplies).toBe(0);
    expect(outcome.answer.evidence).toEqual(['q1']);
    expect(calls).toHaveLength(3);
    expect(calls[1]).toEqual(calls[0]);
  });

  it('a reply cut twice is asked for a third time, with the same messages (his ruling of 2026-10-16: Q6 was cut twice)', async () => {
    // Arrange
    expect(CAP_RETRIES).toBe(2);
    const { adapter, calls } = cutThenScripted(2, [
      queryReply(ZONE_SQL),
      answerReply({ evidence: ['q1'] }),
    ]);

    // Act
    const outcome = await runTurn(turn(adapter));

    // Assert
    expect(outcome.truncatedReplies).toBe(2);
    expect(outcome.rejectedReplies).toBe(0);
    expect(outcome.answer.evidence).toEqual(['q1']);
    expect(calls).toHaveLength(4);
    expect(calls[1]).toEqual(calls[0]);
    expect(calls[2]).toEqual(calls[0]);
  });

  it('a cut on a later call is asked for again with the tool result in place, and a turn that then fails carries the count', async () => {
    // Arrange: the query runs, the reply to its result is cut once, then two bad replies end the turn
    const { adapter, calls } = cutThenScriptedAt(2, [queryReply(ZONE_SQL), 'not json', 'not json']);

    // Act
    const error = await turnErrorOf(runTurn(turn(adapter, { maxAttempts: 2 })));

    // Assert
    expect(error.truncatedReplies).toBe(1);
    expect(error.queries.map((query) => query.id)).toEqual(['q1']);
    expect(calls).toHaveLength(4);
    expect(calls[2]).toEqual(calls[1]);
    expect(lastText(calls[2] ?? [])).toContain('"id":"q1"');
  });

  it('a third cut of the same call is the provider error, after exactly three calls', async () => {
    // Arrange
    const { adapter, calls } = cutThenScripted(3, [queryReply(ZONE_SQL)]);

    // Act + Assert
    await expect(runTurn(turn(adapter))).rejects.toMatchObject({ kind: 'truncated' });
    expect(calls).toHaveLength(3);
  });

  const SYSTEM = 'You answer the driver from his own data.';
  const QUESTION = 'Where do my runs end most often?';
  let db: QueryDb;

  beforeAll(async () => {
    db = openQueryDb(buildDataset([await loadGoldenSource()]));
  });

  afterAll(() => {
    db.close();
  });

  /** An adapter that replays the script, except that one call (1-based)
   * hits the provider's cap `cuts` times before its scripted reply. */
  function cutThenScriptedAt(
    cutCall: number,
    replies: readonly string[],
    cuts = 1,
  ): { adapter: LlmAdapter; calls: (readonly AdapterMessage[])[] } {
    const calls: (readonly AdapterMessage[])[] = [];
    const adapter: LlmAdapter = {
      complete: (_system, messages) => {
        calls.push([...messages]);
        if (calls.length >= cutCall && calls.length < cutCall + cuts) {
          return Promise.reject(
            new LlmError('truncated', 'reply cut at the 16000-token cap (a thinking runaway)'),
          );
        }
        // The cuts already taken before this call, so the script is not skipped
        const cutsSoFar = calls.length >= cutCall ? cuts : 0;
        const reply = replies[calls.length - cutsSoFar - 1];
        return reply === undefined
          ? Promise.reject(new Error('out of replies'))
          : Promise.resolve(reply);
      },
    };
    return { adapter, calls };
  }

  /** An adapter whose first `cuts` replies hit the provider's cap, then the script. */
  function cutThenScripted(
    cuts: number,
    replies: readonly string[],
  ): { adapter: LlmAdapter; calls: (readonly AdapterMessage[])[] } {
    return cutThenScriptedAt(1, replies, cuts);
  }

  function turn(adapter: LlmAdapter, overrides: Partial<TurnOptions> = {}): TurnOptions {
    return { adapter, db, system: SYSTEM, history: [], question: QUESTION, ...overrides };
  }

  async function turnErrorOf(promise: Promise<unknown>): Promise<TurnError> {
    const error: unknown = await promise.then(
      () => new Error('expected the turn to fail'),
      (rejection: unknown) => rejection,
    );
    expect(error).toBeInstanceOf(TurnError);
    return error as TurnError;
  }

  function callMessages(adapter: ScriptedAdapter, index: number): readonly AdapterMessage[] {
    const call = adapter.calls[index];
    if (call === undefined) throw new Error(`no adapter call ${String(index)}`);
    return call.messages;
  }

  function lastText(messages: readonly AdapterMessage[]): string {
    return messages.at(-1)?.text ?? '';
  }

  it('unit: a malformed reply is retried with the field errors, then fails loudly at the attempt limit', async () => {
    // Arrange
    const replies = ['not json 1', 'not json 2', 'not json 3'];
    const adapter = new ScriptedAdapter(replies);

    // Act
    const error = await turnErrorOf(runTurn(turn(adapter)));

    // Assert
    expect(error.attempts).toBe(3);
    expect(error.message).toMatch(/3 attempts/);
    expect(error.message).toMatch(/JSON/);
    expect(error.problems.some((problem) => /JSON/.test(problem))).toBe(true);
    expect(adapter.calls).toHaveLength(3);
    expect(adapter.calls.every((call) => call.system === SYSTEM)).toBe(true);
    const third = callMessages(adapter, 2);
    expect(third[0]).toEqual({ role: 'user', text: QUESTION });
    expect(third).toHaveLength(5);
    expect(third.at(-2)).toEqual({ role: 'assistant', text: 'not json 2' });
    expect(third.at(-1)?.role).toBe('user');
    expect(lastText(third)).toMatch(/JSON/);
  });

  it('fails after one call when maxAttempts is 1', async () => {
    // Arrange
    const adapter = new ScriptedAdapter(['not json 1', 'not json 2']);

    // Act
    const error = await turnErrorOf(runTurn(turn(adapter, { maxAttempts: 1 })));

    // Assert
    expect(error.attempts).toBe(1);
    expect(adapter.calls).toHaveLength(1);
  });

  it('runs the queries, feeds each result back, and returns the grounded answer', async () => {
    // Arrange
    const history: AdapterMessage[] = [
      { role: 'user', text: 'earlier question' },
      { role: 'assistant', text: 'earlier answer' },
    ];
    const answer = answerOf({
      evidence: ['q1', 'q2'],
      ranked: [{ group: 'Brooklyn', n: 17 }],
      sampleSize: 'the cited runs',
      caveats: ['one week'],
    });
    const replies = [queryReply(ZONE_SQL), queryReply(COUNT_SQL), JSON.stringify(answer)];
    const adapter = new ScriptedAdapter(replies);

    // Act
    const outcome = await runTurn(turn(adapter, { history }));

    // Assert: the outcome
    expect(outcome.answer).toEqual(answer);
    expect(outcome.rejectedReplies).toBe(0);
    expect(outcome.queries.map((query) => query.id)).toEqual(['q1', 'q2']);
    expect(outcome.queries.map((query) => query.sql)).toEqual([ZONE_SQL, COUNT_SQL]);
    expect(outcome.queries.every((query) => query.result.ok)).toBe(true);

    // Assert: the conversation the model saw
    expect(adapter.calls).toHaveLength(3);
    for (const call of adapter.calls) expect(call.messages.slice(0, 2)).toEqual(history);
    const third = callMessages(adapter, 2).slice(2);
    expect(third.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
      'user',
    ]);
    expect(third[0]?.text).toBe(QUESTION);
    expect(third[1]?.text).toBe(replies[0]);
    expect(third[3]?.text).toBe(replies[1]);
    const [q1, q2] = outcome.queries;
    if (q1 === undefined || q2 === undefined) throw new Error('two queries expected');
    expect(third[2]?.text).toBe(renderToolResult(q1));
    expect(third[4]?.text).toBe(renderToolResult(q2));
    const q1Result: unknown = JSON.parse(third[2]?.text ?? '');
    expect(q1Result).toMatchObject({ id: 'q1' });
    expect((q1Result as { rows: unknown[] }).rows).toContainEqual({
      dropoff_zone: 'Brooklyn',
      n: 17,
    });
    expect(JSON.parse(third[4]?.text ?? '')).toMatchObject({ id: 'q2', rows: [{ n: 61 }] });
  });

  it('numbers query ids from firstQueryNumber, so ids stay unique across the session', async () => {
    // Arrange
    const adapter = new ScriptedAdapter([
      queryReply(ZONE_SQL),
      queryReply(COUNT_SQL),
      answerReply({ evidence: ['q5', 'q6'], ranked: [{ group: 'Brooklyn', n: 17 }] }),
    ]);

    // Act
    const outcome = await runTurn(turn(adapter, { firstQueryNumber: 5 }));

    // Assert
    expect(outcome.queries.map((query) => query.id)).toEqual(['q5', 'q6']);
    expect(outcome.rejectedReplies).toBe(0);
  });

  it('refuses an answer ranking a thin golden zone, then accepts the corrected answer', async () => {
    // Arrange: in golden, Flushing has 4 runs (thin), Astoria 5 (not thin)
    const thinAnswer = answerReply({ evidence: ['q1'], ranked: [{ group: 'Flushing', n: 4 }] });
    const corrected = answerReply({ evidence: ['q1'], ranked: [] });
    const adapter = new ScriptedAdapter([queryReply(ZONE_SQL), thinAnswer, corrected]);

    // Act
    const outcome = await runTurn(turn(adapter));

    // Assert
    expect(outcome.rejectedReplies).toBe(1);
    expect(outcome.answer.ranked).toEqual([]);
    expect(adapter.calls).toHaveLength(3);
    const third = callMessages(adapter, 2);
    expect(third.at(-2)).toEqual({ role: 'assistant', text: thinAnswer });
    expect(lastText(third)).toContain('Flushing');
    expect(lastText(third)).toMatch(/thin/);
  });

  it('refuses an answer given before any query ran, sends the model to query first, then accepts the answer that follows the query', async () => {
    // Arrange: Q7's shape (answered too-thin on the first call), then the query, then an ungrounded answer
    const early = answerReply({ trust: 'too-thin', evidence: [] });
    const adapter = new ScriptedAdapter([
      early,
      queryReply(COUNT_SQL),
      answerReply({ evidence: [] }),
    ]);

    // Act
    const outcome = await runTurn(turn(adapter));

    // Assert: one attempt spent, the feedback names the rule, the later answer stands (ungrounded, not refused)
    expect(outcome.rejectedReplies).toBe(1);
    expect(outcome.queries.map((query) => query.id)).toEqual(['q1']);
    expect(outcome.answer.evidence).toEqual([]);
    expect(adapter.calls).toHaveLength(3);
    const second = callMessages(adapter, 1);
    expect(second.at(-2)).toEqual({ role: 'assistant', text: early });
    expect(lastText(second)).toMatch(/no query/);
    expect(lastText(second)).toMatch(/query first/);
  });

  it('three answers before any query ran exhaust the turn with the no-query problem, every rejection kept', async () => {
    // Arrange
    const early = answerReply({ trust: 'thin', evidence: [] });
    const adapter = new ScriptedAdapter([early, early, early]);

    // Act
    const error = await turnErrorOf(runTurn(turn(adapter)));

    // Assert
    expect(error.attempts).toBe(3);
    expect(error.problems).toHaveLength(1);
    expect(error.problems[0]).toMatch(/no query/);
    expect(error.queries).toEqual([]);
    expect(error.rejections).toHaveLength(3);
    expect(error.rejections.every((rejection) => rejection.problems[0]?.includes('no query'))).toBe(
      true,
    );
  });

  it('the outcome keeps why each rejected reply was sent back, in order (the Q3 shape: a hand count, then the count queried)', async () => {
    // Arrange: a zone query, an answer stating the thin-zone count it counted itself
    // (the count the golden data gives, read here so the test states the truth), a
    // count query, then the same answer citing both
    const thinCount = db.runQuery(THIN_ZONE_COUNT_SQL);
    if (!thinCount.ok) throw new Error(thinCount.message);
    const thinZones = String(thinCount.rows[0]?.['n']);
    expect(Number(thinZones)).toBeGreaterThan(0);
    const text = `Brooklyn leads. The other ${thinZones} zones are thin.`;
    const adapter = new ScriptedAdapter([
      'not json',
      queryReply(ZONE_SQL),
      answerReply({ answer: text, evidence: ['q1'] }),
      queryReply(THIN_ZONE_COUNT_SQL),
      answerReply({ answer: text, evidence: ['q1', 'q2'] }),
    ]);

    // Act
    const outcome = await runTurn(turn(adapter));

    // Assert
    expect(outcome.rejectedReplies).toBe(2);
    expect(outcome.rejections).toHaveLength(2);
    expect(outcome.rejections[0]?.problems[0]).toMatch(/JSON/i);
    expect(outcome.rejections[0]?.reply).toBe('not json');
    expect(outcome.rejections[1]?.reply).toContain(thinZones);
    expect(outcome.rejections[1]?.problems).toHaveLength(1);
    expect(outcome.rejections[1]?.problems[0]).toContain(`states "${thinZones}"`);
    expect(outcome.queries.map((query) => query.id)).toEqual(['q1', 'q2']);
    expect(lastText(callMessages(adapter, 3))).toContain(`states "${thinZones}"`);
  });

  it('a rejected reply is recorded with its control characters stripped, its newlines kept, and cut at the record limit', async () => {
    // Arrange: a two-line reply with a bell character, then a reply past the limit, then the turn fails
    const twoLines = 'line1\u0007\nline2';
    const long = 'x'.repeat(MAX_REJECTED_REPLY_CHARS + 50);
    const adapter = new ScriptedAdapter([twoLines, long, 'nope']);

    // Act
    const error = await turnErrorOf(runTurn(turn(adapter)));

    // Assert
    expect(error.rejections[0]?.reply).toBe('line1\nline2');
    expect(error.rejections[1]?.reply).toHaveLength(MAX_REJECTED_REPLY_CHARS + 3);
    expect(error.rejections[1]?.reply.endsWith('...')).toBe(true);
  });

  it('feeds a failed query back as its result without counting it as a rejected reply', async () => {
    // Arrange: maxAttempts 2 - had the failed query counted, the refused
    // answer would exhaust the attempts and the turn would throw
    const adapter = new ScriptedAdapter([
      queryReply(FAILING_SQL),
      answerReply({ evidence: ['q1'] }),
      answerReply({ evidence: [] }),
    ]);

    // Act
    const outcome = await runTurn(turn(adapter, { maxAttempts: 2 }));

    // Assert
    expect(outcome.rejectedReplies).toBe(1);
    expect(outcome.answer.evidence).toEqual([]);
    expect(outcome.queries).toHaveLength(1);
    expect(outcome.queries[0]?.result.ok).toBe(false);
    const second = callMessages(adapter, 1);
    expect(second.at(-1)?.role).toBe('user');
    expect(lastText(second)).toContain('sql-error');
    expect(lastText(second)).toContain('nope');
    expect(lastText(callMessages(adapter, 2))).toMatch(/failed/);
  });

  it('refuses a query past the per-turn budget, then accepts the answer', async () => {
    // Arrange
    const adapter = new ScriptedAdapter([
      queryReply(ZONE_SQL),
      queryReply(COUNT_SQL),
      queryReply('SELECT COUNT(*) AS n_days FROM days'),
      answerReply({ evidence: ['q1', 'q2'] }),
    ]);

    // Act
    const outcome = await runTurn(turn(adapter, { maxQueries: 2 }));

    // Assert
    expect(outcome.queries.map((query) => query.id)).toEqual(['q1', 'q2']);
    expect(outcome.rejectedReplies).toBe(1);
    expect(adapter.calls).toHaveLength(4);
    expect(lastText(callMessages(adapter, 3))).toMatch(/budget|2 queries/i);
  });
});
