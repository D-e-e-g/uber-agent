import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadGoldenSource } from './goldenSource.js';
import {
  ScriptedAdapter,
  answerCall,
  queryCall,
  type ScriptedReply,
  type ScriptedToolCall,
} from './scriptedAdapter.js';
import { RECORDED_TEXT_REPLIES } from './fixtures/recordedReplies.js';
import {
  LlmError,
  type AdapterMessage,
  type LlmAdapter,
  type ToolRequest,
} from '../../src/llm/adapter.js';
import { buildDataset } from '../../src/agent/dataset.js';
import { openQueryDb, type QueryDb, type QueryRow } from '../../src/agent/queryDb.js';
import { totalsOf, type GuardedResult } from '../../src/agent/sampleSize.js';
import {
  ANSWER_TOOL,
  buildRetryFeedback,
  checkAnswer,
  queryToolOf,
  readToolCall,
  renderToolResult,
  renderTrustLines,
  SAMPLE_UNITS,
  sampleTextOf,
  TEXT_REPLY_PROBLEM,
  thinShareOf,
  TOOL_CONTRACT,
  TRUST_WORDS,
  type AnswerEnvelope,
  type ExecutedQuery,
  trustOf,
  type AnswerSample,
  type Trust,
} from '../../src/agent/protocol.js';
import {
  CAP_RETRIES,
  CUT_NOTE,
  CutTurnError,
  MAX_REJECTED_REPLY_CHARS,
  runTurn,
  TurnError,
  type TurnOptions,
} from '../../src/agent/chatLoop.js';
import { BREAK_GAP_MIN } from '../../src/agent/waitRule.js';

// The tool protocol (M4 Task 7, plan D2; native tools since 2026-10-20): the
// model proposes, the harness decides. Every model reply is one tool call -
// `query` (one SQL statement for the read-only database) or `answer` (the
// reply to the driver, with its sample size, caveats, the query ids it rests on, and the
// groups it ranks). The harness runs queries itself and refuses an answer
// that cites a query it never ran or a query that failed, or that ranks a
// group the cited results do not show or the guard marked thin. A refusal
// goes back to the model as feedback, like the extraction retry loop; at the
// attempt limit the turn fails loudly.

// Adapter double: replays a script of responses and records every call.
const ZONE_SQL =
  'SELECT dropoff_zone, COUNT(*) AS n FROM runs GROUP BY dropoff_zone ORDER BY n DESC';
/** The count Q3 should have queried instead of counting its rows. */
/** The zones a single completed run ended in: a count the zone table's
 * cells and totals do not carry (18 in golden), so stating it by hand is
 * refused until it is queried. */
const ONE_RUN_ZONE_COUNT_SQL =
  "SELECT COUNT(*) AS n FROM (SELECT dropoff_zone FROM runs WHERE status = 'completed' AND duration_min > 0 GROUP BY dropoff_zone HAVING COUNT(*) = 1)";
const COUNT_SQL = 'SELECT COUNT(*) AS n FROM runs';
const FAILING_SQL = 'SELECT nope FROM runs';

/** The default answer: no sample (the check helper fills the cited one),
 * no missing measurement; the trust word is computed, never written. */
const BASE_ANSWER: AnswerEnvelope = {
  action: 'answer',
  answer: 'Brooklyn is where your runs end most often.',
  missing: null,
  declined: false,
  sample: null,
  caveats: ['one week'],
  evidence: [],
  ranked: [],
};

function answerOf(overrides: Partial<AnswerEnvelope>): AnswerEnvelope {
  return { ...BASE_ANSWER, ...overrides };
}

function queryReply(sql: string): ScriptedToolCall {
  return queryCall(sql);
}

/** The question the fixtures answer; its numbers ground nothing here. */
const QUESTION_TEXT = 'Where do my runs end most often?';

/** The first count cell of the first cited ok result (or its total), the
 * sample a well-formed fixture would give; null when nothing is cited. */
function citedSampleOf(
  answer: AnswerEnvelope,
  executed: readonly ExecutedQuery[],
): AnswerSample | null {
  const cited = executed.find((query) => answer.evidence.includes(query.id) && query.result.ok);
  if (cited === undefined || !cited.result.ok) return null;
  const { countColumn, rows, totals } = cited.result;
  const first = countColumn === null ? undefined : rows[0]?.[countColumn];
  const n = typeof first === 'number' ? first : (totals?.n_total ?? null);
  return n === null ? null : { n, unit: 'runs', slice: '' };
}

/** checkAnswer over the fixtures' question; a fixture that gives no sample
 * gets the cited sample, so the tests of the other rules stay about them. */
function checkAnswerFor(answer: AnswerEnvelope, executed: readonly ExecutedQuery[]) {
  const sample =
    answer.sample === null && answer.evidence.length > 0
      ? citedSampleOf(answer, executed)
      : answer.sample;
  return checkAnswer({ ...answer, sample }, executed, QUESTION_TEXT);
}

/** The sample a scripted answer over the golden store gives by default:
 * 61 is the count of every run, a cell of COUNT_SQL and the n_total of
 * ZONE_SQL alike. */
const GOLDEN_SAMPLE: AnswerSample = { n: 61, unit: 'runs', slice: 'every run' };

function answerReply(overrides: Partial<AnswerEnvelope>): ScriptedToolCall {
  const evidence = overrides.evidence ?? BASE_ANSWER.evidence;
  const sample = overrides.sample === undefined && evidence.length > 0 ? GOLDEN_SAMPLE : null;
  return answerCall(answerOf({ sample, ...overrides }));
}

/** An ok guarded result; columns default to the first row's keys. */
function okGuarded(
  rows: readonly QueryRow[],
  countColumn: 'n' | 'n_days' | null,
  thinRows: readonly number[] = [],
  columns: readonly string[] = Object.keys(rows[0] ?? {}),
): GuardedResult {
  return {
    ok: true,
    columns,
    rows,
    truncated: false,
    note: null,
    countColumn,
    thinRows,
    totals: totalsOf(rows, countColumn, thinRows),
  };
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

function problemsOf(
  check: ReturnType<typeof checkAnswer> | ReturnType<typeof readToolCall>,
): readonly string[] {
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

describe('readToolCall: the two tools, read against their schemas', () => {
  it('reads a query call to its SQL', () => {
    // Act
    const read = readToolCall({ id: 'c1', name: 'query', input: { sql: COUNT_SQL } });

    // Assert
    expect(read).toEqual({ ok: true, action: 'query', sql: COUNT_SQL });
  });

  it('reads an answer call to the envelope, action tag restored', () => {
    // Arrange
    const { action: _action, ...input } = answerOf({ evidence: ['q1'] });

    // Act
    const read = readToolCall({ id: 'c1', name: 'answer', input });

    // Assert
    expect(read).toEqual({ ok: true, action: 'answer', answer: answerOf({ evidence: ['q1'] }) });
  });

  it('refuses an answer call with no declined field, or a declined that is not true or false, naming the field', () => {
    // Arrange
    const { action: _action, declined: _declined, ...withoutCall } = answerOf({ evidence: ['q1'] });

    // Act
    const missing = readToolCall({ id: 'c1', name: 'answer', input: withoutCall });
    const unknown = readToolCall({
      id: 'c2',
      name: 'answer',
      input: { ...withoutCall, declined: 'maybe' },
    });

    // Assert
    expect(missing.ok).toBe(false);
    expect(problemsOf(missing).join(' ')).toMatch(/\bdeclined\b/);
    expect(unknown.ok).toBe(false);
    expect(problemsOf(unknown).join(' ')).toMatch(/\bdeclined\b/);
  });

  it('refuses a query call with no SQL, naming the field', () => {
    // Act
    const read = readToolCall({ id: 'c1', name: 'query', input: { sql: '   ' } });

    // Assert
    expect(read.ok).toBe(false);
    expect(problemsOf(read).join(' ')).toMatch(/sql/);
  });

  it('refuses an answer call missing fields, naming each', () => {
    // Act
    const read = readToolCall({ id: 'c1', name: 'answer', input: { answer: 'Brooklyn.' } });

    // Assert
    expect(read.ok).toBe(false);
    const problems = problemsOf(read).join(' ');
    for (const field of ['sample', 'missing', 'caveats', 'evidence', 'ranked']) {
      expect(problems).toContain(field);
    }
  });

  it('refuses an unknown sample unit and a negative n', () => {
    // Act
    const unit = readToolCall({
      id: 'c1',
      name: 'answer',
      input: { ...answerOf({}), action: undefined, sample: { n: 15, unit: 'miles', slice: '' } },
    });
    const n = readToolCall({
      id: 'c1',
      name: 'answer',
      input: { ...answerOf({ ranked: [{ group: 'Brooklyn', n: -1 }] }), action: undefined },
    });

    // Assert
    expect(unit.ok).toBe(false);
    expect(problemsOf(unit).join(' ')).toMatch(/unit/);
    expect(n.ok).toBe(false);
    expect(problemsOf(n).join(' ')).toMatch(/n\b/);
  });

  it('refuses a call to a tool that does not exist, naming the three that do', () => {
    // Act
    const read = readToolCall({ id: 'c1', name: 'x', input: {} });

    // Assert
    expect(read.ok).toBe(false);
    expect(problemsOf(read)[0]).toMatch(/tool "x" does not exist: call query, recommend or answer/);
  });

  it('the two tool specs carry strict-ready schemas: no draft header, every field required, no extra fields', () => {
    for (const tool of [ANSWER_TOOL, queryToolOf(8, 50)]) {
      expect(tool.inputSchema['$schema']).toBeUndefined();
      expect(tool.inputSchema['additionalProperties']).toBe(false);
      const required = tool.inputSchema['required'] as string[];
      const properties = Object.keys(tool.inputSchema['properties'] as object);
      expect([...required].sort()).toEqual([...properties].sort());
    }
    expect(ANSWER_TOOL.inputSchema['properties']).not.toHaveProperty('action');
    // The keywords strict tool use refuses are gone from the request side; the zod read keeps them
    const keywordsIn = (value: unknown): string[] =>
      Array.isArray(value)
        ? value.flatMap(keywordsIn)
        : typeof value === 'object' && value !== null
          ? Object.entries(value).flatMap(([key, entry]) => [key, ...keywordsIn(entry)])
          : [];
    for (const tool of [ANSWER_TOOL, queryToolOf(8, 50)]) {
      const keywords = keywordsIn(tool.inputSchema);
      for (const banned of ['minLength', 'maxLength', 'minimum', 'maximum', 'pattern']) {
        expect(keywords, tool.name).not.toContain(banned);
      }
    }
    expect(readToolCall({ id: 'c', name: 'query', input: { sql: '' } }).ok).toBe(false);
    expect(
      readToolCall({
        id: 'c',
        name: 'answer',
        input: { ...answerOf({ ranked: [{ group: 'x', n: -1 }] }), action: undefined },
      }).ok,
    ).toBe(false);
    expect(queryToolOf(8, 50).description).toContain('8 queries');
    expect(queryToolOf(8, 50).description).toContain('50 rows');
  });

  it('the contract names the two tools, the four trust words and the declined field (his decision of 2026-11-07)', () => {
    expect(TOOL_CONTRACT).toMatch(/exactly one tool call/);
    expect(TOOL_CONTRACT).toContain('query');
    expect(TOOL_CONTRACT).toContain('answer');
    expect(TRUST_WORDS).toEqual(['solid', 'partly thin', 'no call', 'not-in-data']);
    for (const word of TRUST_WORDS) expect(TOOL_CONTRACT).toContain(word);
    expect(TOOL_CONTRACT).toMatch(/\bdeclined\b/);
    const schema = ANSWER_TOOL.inputSchema as { required?: readonly string[] };
    expect(schema.required).toContain('declined');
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
    expect(check).toMatchObject({ ok: true });
  });

  it('accepts an answer with no evidence when the only query that ran failed', () => {
    // Act
    const check = checkAnswerFor(answerOf({ evidence: [] }), [FAILED_Q2]);

    // Assert
    expect(check).toMatchObject({ ok: true });
  });

  it('refuses an answer that cites no query when the turn ran none, and sends the model to query first (his ruling of 2026-10-16)', () => {
    // Act: Q7's shape in the second snapshot pass, answered on the first call
    const check = checkAnswerFor(answerOf({ evidence: [] }), []);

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
    const check = checkAnswerFor(answerOf({ missing: 'sessions', evidence: [] }), []);

    // Assert
    expect(check).toMatchObject({ ok: true });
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
    expect(check).toMatchObject({ ok: true });
  });

  it("the sample's n must be a cited count cell: a hand count is refused naming the field; the cited n, a total and the question's count are not what it takes", () => {
    // Arrange: the trust line prints the sample to the driver, so n is held to the cell rule (his ruling (b) of 2026-10-27)
    const handCount = answerOf({ sample: { n: 33, unit: 'zones', slice: '' }, evidence: ['q1'] });
    const cited = answerOf({
      sample: { n: 15, unit: 'runs', slice: 'Brooklyn' },
      evidence: ['q1'],
    });
    const total = answerOf({
      sample: { n: 19, unit: 'runs', slice: 'every zone' },
      evidence: ['q1'],
    });

    // Act
    const refused = checkAnswerFor(handCount, [ZONE_Q1]);

    // Assert
    expect(problemsOf(refused)).toHaveLength(1);
    expect(problemsOf(refused)[0]).toMatch(/sample n 33 is not a count cell/);
    expect(checkAnswerFor(cited, [ZONE_Q1])).toMatchObject({ ok: true });
    expect(checkAnswerFor(total, [ZONE_Q1])).toMatchObject({ ok: true });
  });

  it("the sample's n may be n_days, and 0 off an empty result's total (an empty result is a decline: no call)", () => {
    // Arrange
    const days = executed('q1', okGuarded([{ day_of_week: 'Fri', n_days: 4 }], 'n_days'));
    const empty = executed('q1', okGuarded([], 'n', [], ['dropoff_zone', 'n']));

    // Assert
    expect(
      checkAnswer(
        answerOf({ sample: { n: 4, unit: 'days', slice: 'Fridays' }, evidence: ['q1'] }),
        [days],
        QUESTION_TEXT,
      ),
    ).toMatchObject({ ok: true, answer: { trust: 'solid' } });
    expect(
      checkAnswer(
        answerOf({
          answer: 'No rows.',
          declined: true,
          sample: { n: 0, unit: 'runs', slice: '' },
          evidence: ['q1'],
        }),
        [empty],
        QUESTION_TEXT,
      ),
    ).toMatchObject({ ok: true, answer: { trust: 'no call' } });
  });

  it('the sample is null exactly when nothing is cited: null with evidence is refused, a sample with no evidence too', () => {
    // Act
    const nullWithEvidence = checkAnswer(
      answerOf({ sample: null, evidence: ['q1'] }),
      [ZONE_Q1],
      QUESTION_TEXT,
    );
    const sampleWithout = checkAnswerFor(
      answerOf({ sample: { n: 15, unit: 'runs', slice: '' }, evidence: [] }),
      [ZONE_Q1],
    );

    // Assert
    expect(problemsOf(nullWithEvidence)).toHaveLength(1);
    expect(problemsOf(nullWithEvidence)[0]).toMatch(/sample is null but the answer cites evidence/);
    expect(problemsOf(sampleWithout)).toHaveLength(1);
    expect(problemsOf(sampleWithout)[0]).toMatch(/nothing cited/);
  });

  it("the wait rule's break cutoff may be named without a cell (Q8 of the fourth snapshot pass); a minute figure near it may not", () => {
    // Arrange: the wait query cites no 60; the cutoff is the system prompt's own constant
    const waits = executed('q1', okGuarded([{ dropoff_zone: 'Hollis', n: 7, avg_wait: 8.1 }], 'n'));
    const namesRule = answerOf({
      answer: `Hollis leaves you waiting 8.1 minutes; gaps over ${String(BREAK_GAP_MIN)} minutes are left out.`,
      sample: { n: 7, unit: 'waits', slice: 'Hollis' },
      evidence: ['q1'],
    });
    const claims = answerOf({
      ...namesRule,
      answer: 'Hollis leaves you waiting 8.1 minutes; gaps over 61 minutes are left out.',
    });

    const bareValue = answerOf({ ...namesRule, answer: 'Hollis pays about $60 an hour.' });

    // Act + Assert
    expect(checkAnswerFor(namesRule, [waits])).toMatchObject({ ok: true });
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
    expect(checkAnswerFor(exact, [rate])).toMatchObject({ ok: true });
  });

  it('a number the question itself prints is accepted without a cell', () => {
    // Act
    const check = checkAnswer(
      answerOf({
        answer: 'Under $10 the runs pay less.',
        evidence: ['q1'],
        sample: { n: 15, unit: 'runs', slice: '' },
      }),
      [ZONE_Q1],
      'Are offers under $10 worth taking?',
    );

    // Assert
    expect(check).toMatchObject({ ok: true });
  });

  it('the answer tool refuses an id off the not-captured list, naming the field', () => {
    // Act
    const { action: _action, ...input } = answerOf({ evidence: [] });
    const read = readToolCall({
      id: 'call_1',
      name: 'answer',
      input: { ...input, missing: 'weather' },
    });

    // Assert
    expect(read.ok).toBe(false);
    if (read.ok) throw new Error('unreachable');
    expect(read.problems.join('\n')).toMatch(/missing/);
  });

  it('a number-free not-in-data answer is accepted with no cells at all', () => {
    // Act
    const check = checkAnswerFor(
      answerOf({
        missing: 'sessions',
        evidence: [],
        answer: 'The app never records when you log on.',
      }),
      [],
    );

    // Assert
    expect(check).toMatchObject({ ok: true });
  });

  it('accepts an answer citing only a query that ran and succeeded', () => {
    // Act
    const check = checkAnswerFor(answerOf({ evidence: ['q1'] }), [ZONE_Q1, FAILED_Q2]);

    // Assert
    expect(check).toMatchObject({ ok: true });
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
    expect(check).toMatchObject({ ok: true });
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
    expect(check).toMatchObject({ ok: true });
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
    expect(check).toMatchObject({ ok: true });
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
    expect(check).toMatchObject({ ok: true });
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

describe('trustOf: the trust word is computed from the rows the answer uses (his decision 1 of 2026-10-21; computed in code since his ruling of 2026-10-27; behavior-first words since his ruling of 2026-11-07)', () => {
  /** Q4's shape in the passes of 2026-10-20: a by-type table whose third
   * row (Order and pay, 2 runs) is thin and never used by the answer. */
  const TYPES_Q1 = executed(
    'q1',
    okGuarded(
      [
        { type: 'EATS Delivery', n: 99, active_per_hr: 2278.4 },
        { type: 'Shop and pay', n: 41, active_per_hr: 2137.1 },
        { type: 'Order and pay', n: 2, active_per_hr: 3936.0 },
      ],
      'n',
      [2],
    ),
    'SELECT type, COUNT(*) AS n, SUM(total_cents)*60.0/SUM(duration_min) AS active_per_hr FROM runs GROUP BY type',
  );
  const Q4_TEXT = 'Does EATS Delivery or Shop and pay pay better per hour?';
  const TYPES_SAMPLE: AnswerSample = { n: 99, unit: 'trips', slice: 'EATS Delivery' };

  function trustFor(overrides: Partial<AnswerEnvelope>, queries: readonly ExecutedQuery[]): Trust {
    return trustOf(answerOf({ evidence: ['q1'], sample: TYPES_SAMPLE, ...overrides }), queries);
  }

  it('solid when every cell the answer prints sits on a thick row, though a thin row it never uses is in the result', () => {
    // Act
    const check = checkAnswer(
      answerOf({
        answer: 'EATS Delivery made $22.78 active $/hr against $21.37 for Shop and pay.',
        evidence: ['q1'],
        sample: TYPES_SAMPLE,
      }),
      [TYPES_Q1],
      Q4_TEXT,
    );

    // Assert: the accepted answer carries the computed word
    expect(check).toMatchObject({ ok: true, answer: { trust: 'solid' } });
  });

  it('partly thin when a call is made and a cell the answer prints is on a thin row beside a thick one', () => {
    expect(
      trustFor(
        { answer: 'Order and pay pays best at $39.36 active $/hr, then EATS Delivery at $22.78.' },
        [TYPES_Q1],
      ),
    ).toBe('partly thin');
  });

  it("no call when every row the answer uses is thin (the one figure printed is the thin row's), whatever the answer declares", () => {
    expect(trustFor({ answer: 'Order and pay pays $39.36 active $/hr.' }, [TYPES_Q1])).toBe(
      'no call',
    );
    expect(
      trustFor({ answer: 'Order and pay pays $39.36 active $/hr.', declined: true }, [TYPES_Q1]),
    ).toBe('no call');
  });

  it('partly thin carries its share: the thin rows of the rows read, 1 of 3, rendered on the trust line', () => {
    // Arrange: the answer makes a call off all three type rows
    const answer = answerOf({
      answer: 'Order and pay pays best at $39.36 active $/hr, then EATS Delivery at $22.78.',
      evidence: ['q1'],
      sample: TYPES_SAMPLE,
    });

    // Act
    const check = checkAnswer(answer, [TYPES_Q1], Q4_TEXT);

    // Assert
    expect(thinShareOf(answer, [TYPES_Q1])).toEqual({ thin: 1, of: 2 });
    expect(check.ok).toBe(true);
    if (check.ok) {
      expect(check.answer.thinShare).toEqual({ thin: 1, of: 2 });
      expect(renderTrustLines(check.answer)).toEqual([
        'Trust: partly thin: 1 of 2 - 99 trips (EATS Delivery)',
      ]);
    }
  });

  it("no call when the answer declares none on mixed rows (Q10's shape: the thin Hollis row beside the thick total), with no share", () => {
    // Arrange: Hollis (5 waits, thin) beside every wait (160, thick); the answer prints both and makes no call
    const hollis = executed(
      'q1',
      okGuarded(
        [
          { dropoff_zone: 'Hollis', n: 5, avg_wait: 8.0 },
          { dropoff_zone: 'ALL waits', n: 160, avg_wait: 4.4 },
        ],
        'n',
        [0],
      ),
    );
    const answer = answerOf({
      answer: "Can't call Hollis on 5 waits: they average 8.0 minutes against 4.4 over every wait.",
      declined: true,
      evidence: ['q1'],
      sample: { n: 5, unit: 'waits', slice: 'Hollis dropoffs' },
    });

    // Act
    const check = checkAnswer(answer, [hollis], 'Is Hollis a good place to drop off?');

    // Assert: a declared call on the same rows would be partly thin 1 of 2
    expect(trustOf(answer, [hollis])).toBe('no call');
    expect(thinShareOf(answer, [hollis])).toBeNull();
    expect(check).toMatchObject({ ok: true, answer: { trust: 'no call', thinShare: null } });
    expect(trustOf({ ...answer, declined: false }, [hollis])).toBe('partly thin');
    expect(thinShareOf({ ...answer, declined: false }, [hollis])).toEqual({ thin: 1, of: 2 });
  });

  it('solid for a plain descriptive answer on thick rows (Q2 of the phase 4 run: 160 waits, median 0 minutes): the label comes from the data, never from whether the answer gives advice (his decision of 2026-11-07)', () => {
    // Arrange: Q2's two cited rows, both thick, and its answer, which states the figures and declines nothing
    const waits = executed(
      'q1',
      okGuarded([{ n: 160, avg_wait: 4.4375, med_wait: 0, zero_waits: 94 }], 'n'),
      'SELECT COUNT(*) AS n, AVG(wait_min) AS avg_wait, median(wait_min) AS med_wait, SUM(wait_min=0) AS zero_waits FROM waits',
    );
    const days = executed(
      'q2',
      okGuarded([{ n_days: 22, dead: 743, waits: 710 }], 'n_days'),
      'SELECT COUNT(*) AS n_days, SUM(dead_min) AS dead, SUM(waits_min) AS waits FROM day_rates',
    );
    const answer = answerOf({
      answer:
        'Between deliveries you usually wait no time at all: the median wait is 0 minutes and the average is 4.44 minutes over 160 waits. Across 22 worked days, Uber counts 743 minutes online with no trip, and the waits add up to 710 of those minutes.',
      declined: false,
      evidence: ['q1', 'q2'],
      sample: { n: 160, unit: 'waits', slice: 'waits after completed trips' },
    });

    // Act
    const check = checkAnswer(answer, [waits, days], "What's my dead time between deliveries?");

    // Assert
    expect(check).toMatchObject({ ok: true, answer: { trust: 'solid', thinShare: null } });
    if (check.ok) {
      expect(renderTrustLines(check.answer)).toEqual([
        'Trust: solid - 160 waits (waits after completed trips)',
      ]);
    }
  });

  it('a decline on thick rows alone is refused and sent back: no call needs a thin or empty cited row that shows the data cannot carry the answer (his decision of 2026-11-07)', () => {
    // Arrange: the Q2 bug in the new field: a plain answer on one thick row, declared declined
    const thick = executed('q1', okGuarded([{ dropoff_zone: 'Brooklyn', n: 15 }], 'n'));
    const answer = answerOf({
      answer: 'Brooklyn.',
      declined: true,
      evidence: ['q1'],
      sample: { n: 15, unit: 'runs', slice: '' },
    });

    // Act
    const problems = problemsOf(checkAnswer(answer, [thick], QUESTION_TEXT));

    // Assert
    expect(problems.join(' ')).toMatch(/declined.*thick/);
  });

  it('an answer that does not decline on rows that are all thin is refused and sent back to say the data cannot carry it (his decision of 2026-11-07)', () => {
    // Arrange: Order and pay alone, 2 runs, stated as a plain figure
    const thin = executed(
      'q1',
      okGuarded([{ type: 'Order and pay', n: 2, active_per_hr: 3936.0 }], 'n', [0]),
    );
    const answer = answerOf({
      answer: 'Order and pay pays $39.36 active $/hr.',
      declined: false,
      evidence: ['q1'],
      sample: { n: 2, unit: 'trips', slice: 'Order and pay' },
    });

    // Act
    const problems = problemsOf(checkAnswer(answer, [thin], QUESTION_TEXT));

    // Assert
    expect(problems.join(' ')).toMatch(/every row .* is thin/);
  });

  it("a count cell never makes a row used: printing only the thick row's count leaves no row used, so every cited row counts and the thin one makes it partly thin", () => {
    expect(trustFor({ answer: 'You did 99 EATS Delivery runs.' }, [TYPES_Q1])).toBe('partly thin');
  });

  it('with no figure printed and nothing ranked, every cited row is read: a thin row among thick ones is partly thin, all thick is solid', () => {
    expect(trustFor({ answer: 'Shop and pay is the better type.' }, [TYPES_Q1])).toBe(
      'partly thin',
    );
    expect(
      trustFor({ answer: 'Brooklyn.', sample: { n: 15, unit: 'runs', slice: '' } }, [ZONE_Q1]),
    ).toBe('partly thin');
    const thick = executed('q1', okGuarded([{ dropoff_zone: 'Brooklyn', n: 15 }], 'n'));
    expect(
      trustFor({ answer: 'Brooklyn.', sample: { n: 15, unit: 'runs', slice: '' } }, [thick]),
    ).toBe('solid');
  });

  it('a ranked entry names its row as used: ranking the thin row alone makes the word no call, and the rank and the missing decline are refused', () => {
    // Act
    const answer = answerOf({
      answer: 'Order and pay leads.',
      evidence: ['q1'],
      sample: TYPES_SAMPLE,
      ranked: [{ group: 'Order and pay', n: 2 }],
    });
    const check = checkAnswer(answer, [TYPES_Q1], Q4_TEXT);

    // Assert
    expect(trustOf(answer, [TYPES_Q1])).toBe('no call');
    expect(problemsOf(check)).toHaveLength(2);
    expect(problemsOf(check)[0]).toMatch(/not ranked/);
    expect(problemsOf(check)[1]).toMatch(/every row the answer rests on is thin/);
  });

  it('a ranked thick row is a used row: solid stands though an unranked thin row is in the result', () => {
    expect(
      trustFor({ answer: 'EATS Delivery leads.', ranked: [{ group: 'EATS Delivery', n: 99 }] }, [
        TYPES_Q1,
      ]),
    ).toBe('solid');
  });

  it('a figure two rows share counts for both: a thin row sharing the printed figure makes the word partly thin', () => {
    // Arrange: the thin row's rate rounds to the same $22.78
    const shared = executed(
      'q1',
      okGuarded(
        [
          { type: 'EATS Delivery', n: 99, active_per_hr: 2278.4 },
          { type: 'Order and pay', n: 2, active_per_hr: 2278.0 },
        ],
        'n',
        [1],
      ),
    );

    // Assert
    expect(trustFor({ answer: 'EATS Delivery made $22.78 active $/hr.' }, [shared])).toBe(
      'partly thin',
    );
  });

  it('the answer is read as the numbers rule reads it: a rule constant (60 minutes) and a result label (17-20) make no row used', () => {
    // Arrange: the thin band's wait is 60.2 minutes; the answer names the 60-minute break cutoff
    const bands = executed(
      'q1',
      okGuarded(
        [
          { band: '17-20', n: 30, avg_wait: 8.1 },
          { band: '20-23', n: 3, avg_wait: 60.2 },
        ],
        'n',
        [1],
      ),
    );

    // Assert: only the thick band is used
    expect(
      trustFor(
        {
          answer: 'In the 17-20 band the wait is 8.1 minutes; gaps over 60 minutes are left out.',
          sample: { n: 30, unit: 'waits', slice: '17-20' },
        },
        [bands],
      ),
    ).toBe('solid');
  });

  it('no call when nothing cited succeeded or any cited result is empty, even beside thick rows; not-in-data whenever a measurement is named', () => {
    const empty = executed('q2', okGuarded([], 'n', [], ['dropoff_zone', 'n']));
    expect(trustFor({ answer: 'No rows.', sample: null, evidence: [] }, [TYPES_Q1])).toBe(
      'no call',
    );
    expect(
      trustFor(
        { answer: 'No rows.', sample: { n: 0, unit: 'runs', slice: '' }, evidence: ['q2'] },
        [empty],
      ),
    ).toBe('no call');
    expect(
      trustFor(
        { answer: 'EATS Delivery made $22.78 active $/hr; no rain runs.', evidence: ['q1', 'q2'] },
        [TYPES_Q1, empty],
      ),
    ).toBe('no call');
    expect(trustFor({ answer: 'Never captured.', missing: 'sessions' }, [TYPES_Q1])).toBe(
      'not-in-data',
    );
  });

  it('a row-level listing carries no sample size, so its rows read as thin: a listing cited alone or printed from is never solid', () => {
    // Arrange: two long runs listed, no count column; their count beside, thin
    const listing = executed(
      'q1',
      okGuarded(
        [
          { run_id: 7, total_cents: 2150 },
          { run_id: 9, total_cents: 3320 },
        ],
        null,
      ),
      'SELECT run_id, total_cents FROM runs WHERE miles >= 15',
    );
    const count = executed(
      'q2',
      okGuarded([{ n: 2 }], 'n', [0]),
      'SELECT COUNT(*) AS n FROM runs WHERE miles >= 15',
    );

    // Assert
    expect(
      trustFor(
        {
          answer: 'The two long runs paid $21.50 and $33.20.',
          sample: { n: 2, unit: 'runs', slice: '' },
          evidence: ['q1', 'q2'],
        },
        [listing, count],
      ),
    ).toBe('no call');
    expect(trustFor({ answer: 'Long runs pay.', sample: null, evidence: ['q1'] }, [listing])).toBe(
      'no call',
    );
  });

  it('an answer citing nothing after a query ran is accepted by the turn as no call: the chat prints it ungrounded', () => {
    // Act
    const check = checkAnswer(
      answerOf({ answer: 'Shop and pay is the better type.', evidence: [] }),
      [TYPES_Q1],
      Q4_TEXT,
    );

    // Assert
    expect(check).toMatchObject({ ok: true, answer: { trust: 'no call' } });
  });
});

describe('checkAnswer: the totals behind a grouped result are cells (diagnosis step 4)', () => {
  // The snapshot-3 replay refused "179" (the runs behind a by-zone table),
  // "33" (its groups) and "0" (the duration > 0 filter): wholes the model
  // can read off the result it cites but no row carries. The guard's
  // totals and the declared rule constants ground them.
  const byZone = executed(
    'q1',
    okGuarded(
      [
        { dropoff_zone: 'Brooklyn', n: 100, avg_cents: 1450 },
        { dropoff_zone: 'Jamaica', n: 75, avg_cents: 1300 },
        { dropoff_zone: 'Astoria', n: 4, avg_cents: 1900 },
      ],
      'n',
      [2],
    ),
  );

  it('accepts the sum of the counts (n_total) as a count the answer may state', () => {
    const check = checkAnswerFor(
      answerOf({
        answer: 'Brooklyn, over 179 completed runs across the zones.',
        evidence: ['q1'],
      }),
      [byZone],
    );

    expect(check.ok).toBe(true);
  });

  it('accepts the group count and the thin-group count the same way', () => {
    const check = checkAnswerFor(
      answerOf({
        answer: 'Brooklyn leads; 3 zones in all, 1 of them too thin to rank.',
        evidence: ['q1'],
      }),
      [byZone],
    );

    expect(check.ok).toBe(true);
  });

  /** One thick group: totals n_total 100, groups 1, thin_groups 0. */
  const noThin = executed(
    'q1',
    okGuarded([{ dropoff_zone: 'Brooklyn', n: 100, avg_cents: 1450 }], 'n'),
  );

  it('a zero thin-group count grounds nothing: $0 in tips is not a cell', () => {
    const check = checkAnswerFor(
      answerOf({ answer: 'Brooklyn leads with $0 in tips.', evidence: ['q1'] }),
      [noThin],
    );

    expect(check.ok).toBe(false);
    expect(hasProblem(problemsOf(check), '"$0"')).toBe(true);
  });

  it('a total is a count, so it never grounds a percentage', () => {
    const check = checkAnswerFor(
      answerOf({ answer: 'Brooklyn takes 179% of the runs.', evidence: ['q1'] }),
      [byZone],
    );

    expect(check.ok).toBe(false);
    expect(hasProblem(problemsOf(check), '179%')).toBe(true);
  });

  it('a total is not grounded by an uncited result, nor by a non-aggregate one', () => {
    const listing = executed(
      'q2',
      okGuarded([{ run_id: 1 }, { run_id: 2 }], null),
      'SELECT run_id FROM runs',
    );

    const uncited = checkAnswerFor(answerOf({ answer: 'Over 179 runs.', evidence: ['q2'] }), [
      byZone,
      listing,
    ]);

    expect(uncited.ok).toBe(false);
    expect(hasProblem(problemsOf(uncited), '"179"')).toBe(true);
  });

  it.each([
    ['the run limit', 'Thin means 5 or fewer runs in the slice.'],
    ['the run limit in trips', 'A slice of 5 or fewer trips is thin.'],
    ['the day limit', 'A weekday with 3 or fewer days is reported, never ranked.'],
    ['the old wording of the run minimum', 'Thin means under 5 runs in the slice.'],
    ['the completed filter', 'Only completed runs with duration_min > 0 count.'],
    ['the completed filter, spelled duration', 'Only runs with duration > 0 count.'],
    ['the break cutoff', 'Gaps over 60 minutes are breaks and are left out.'],
  ])('accepts %s, a rule constant the prompt hands the model, without a cell', (_, text) => {
    const check = checkAnswerFor(answerOf({ answer: `Brooklyn. ${text}`, evidence: ['q1'] }), [
      byZone,
    ]);

    expect(check.ok).toBe(true);
  });

  it('the rule constant is bound to its unit: a bare 5, and 5 days (the run minimum with the day unit), still need a cell', () => {
    const check = checkAnswerFor(
      answerOf({ answer: 'Brooklyn, by 5 over 5 days.', evidence: ['q1'] }),
      [byZone],
    );

    expect(check.ok).toBe(false);
    expect(hasProblem(problemsOf(check), '"5"')).toBe(true);
  });

  it('the break cutoff and the completed filter are given in the answer too', () => {
    const check = checkAnswerFor(
      answerOf({
        answer:
          'Brooklyn, over completed runs with duration_min > 0; gaps over 60 minutes left out.',
        evidence: ['q1'],
      }),
      [byZone],
    );

    expect(check.ok).toBe(true);
  });
});

describe('buildRetryFeedback and renderToolResult', () => {
  it('feedback lists every problem and restates both tools', () => {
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
      totals: { n_total: 19, groups: 2, thin_groups: 1 },
    });
  });

  it('renders a non-aggregate result with null totals', () => {
    const listing = executed('q3', okGuarded([{ run_id: 1 }], null), 'SELECT run_id FROM runs');

    const rendered: unknown = JSON.parse(renderToolResult(listing));

    expect(rendered).toMatchObject({ id: 'q3', countColumn: null, totals: null });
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
      complete: () => Promise.reject(new Error('not the text path')),
      completeWithTools: () => {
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

  it('a third cut ends the turn as a CutTurnError carrying the three cuts, after exactly three calls', async () => {
    // Arrange
    const { adapter, calls } = cutThenScripted(3, [queryReply(ZONE_SQL)]);

    // Act
    const error = await runTurn(turn(adapter)).catch((caught: unknown) => caught);

    // Assert
    expect(error).toBeInstanceOf(CutTurnError);
    expect((error as CutTurnError).truncatedReplies).toBe(3);
    expect((error as CutTurnError).message).toMatch(/cut at the 16000-token cap/);
    expect(calls).toHaveLength(3);
  });

  it('the cap policy: the same request once more, then one changed request that carries the cut note, with thinking and the tool choice untouched (his OK of 2026-10-26, step 5)', async () => {
    // Arrange: two cuts, then the script runs on the changed request
    const { adapter, requests } = cutThenScripted(2, [
      queryReply(ZONE_SQL),
      answerReply({ evidence: ['q1'] }),
    ]);

    // Act
    const outcome = await runTurn(turn(adapter));

    // Assert: requests 1 and 2 are the plain request; request 3 carries the note once; request 4 is plain again
    expect(outcome.truncatedReplies).toBe(2);
    expect(requests[0]?.cutNote).toBeUndefined();
    expect(requests[1]).toEqual(requests[0]);
    expect(requests[2]?.cutNote).toBe(CUT_NOTE);
    expect(CUT_NOTE).toMatch(/output cap/);
    expect(CUT_NOTE).toMatch(/run one query now/);
    expect(CUT_NOTE).toMatch(/answer now/);
    expect(requests[3]?.cutNote).toBeUndefined();
    expect(requests.map((request) => request?.tools.map((tool) => tool.name))).toEqual(
      Array.from({ length: 4 }, () => ['query', 'recommend', 'answer']),
    );
  });

  it("the changed request is the same note once the query budget is spent, and the query tool's description carries the turn's budget", async () => {
    // Arrange: a budget of one query, spent, then two cuts on the next call
    const { adapter, requests } = cutThenScriptedAt(
      2,
      [queryReply(ZONE_SQL), answerReply({ evidence: ['q1'] })],
      2,
    );

    // Act
    const outcome = await runTurn(turn(adapter, { maxQueries: 1 }));

    // Assert
    expect(outcome.queries).toHaveLength(1);
    expect(requests[3]?.cutNote).toBe(CUT_NOTE);
    expect(requests[0]?.tools[0]?.description).toContain('up to 1 queries');
  });

  it('a cut on a later call after queries ran ends as a CutTurnError that keeps the queries, the rejections and every cut', async () => {
    // Arrange: a query, a bad reply, then three cuts
    const { adapter } = cutThenScriptedAt(3, [queryReply(ZONE_SQL), 'not json'], 3);

    // Act
    const error = await runTurn(turn(adapter)).catch((caught: unknown) => caught);

    // Assert
    expect(error).toBeInstanceOf(CutTurnError);
    const cut = error as CutTurnError;
    expect(cut.truncatedReplies).toBe(3);
    expect(cut.queries.map((query) => query.id)).toEqual(['q1']);
    expect(cut.rejections).toHaveLength(1);
  });

  it('replay: every reply the model wrote as tool markup or prose on the fifth snapshot pass is one rejection as text, recorded as written', async () => {
    for (const recorded of RECORDED_TEXT_REPLIES) {
      // Arrange: the recorded text, then the script recovers
      const adapter = new ScriptedAdapter([
        recorded.text,
        queryReply(COUNT_SQL),
        answerReply({ evidence: ['q1'] }),
      ]);

      // Act
      const outcome = await runTurn(turn(adapter));

      // Assert
      expect(outcome.rejectedReplies, recorded.name).toBe(1);
      expect(outcome.rejections[0]?.problems, recorded.name).toEqual([TEXT_REPLY_PROBLEM]);
      expect(outcome.rejections[0]?.reply, recorded.name).toBe(
        recorded.text.trim() === '' ? '' : recorded.text,
      );
      expect(lastText(callMessages(adapter, 1)), recorded.name).toContain(TEXT_REPLY_PROBLEM);
      expect(callMessages(adapter, 1).at(-1)?.toolResult, recorded.name).toBeUndefined();
    }
  });

  it('a rejected tool call is answered with its own tool result flagged as an error; a text reply with a plain user turn', async () => {
    // Arrange: an answer call before any query (refused), then a query, then the answer
    const adapter = new ScriptedAdapter([
      answerReply({ evidence: [] }),
      queryReply(COUNT_SQL),
      answerReply({ evidence: ['q1'] }),
    ]);

    // Act
    await runTurn(turn(adapter));

    // Assert
    const feedback = callMessages(adapter, 1).at(-1);
    expect(feedback?.role).toBe('user');
    expect(feedback?.toolResult?.callId).toBe(callMessages(adapter, 1).at(-2)?.toolCall?.id);
    expect(feedback?.toolResult?.isError).toBe(true);
    expect(feedback?.toolResult?.content).toMatch(/no query/);
    const result = callMessages(adapter, 2).at(-1);
    expect(result?.toolResult?.isError).toBe(false);
    expect(result?.toolResult?.content).toContain('"id":"q1"');
  });

  it('a call to a tool that does not exist, or an answer off its schema, is one rejection with the problem named', async () => {
    // Arrange
    const adapter = new ScriptedAdapter([
      { tool: 'x', input: {} },
      { tool: 'answer', input: { answer: 'Brooklyn.' } },
      queryReply(COUNT_SQL),
      answerReply({ evidence: ['q1'] }),
    ]);

    // Act
    const outcome = await runTurn(turn(adapter));

    // Assert
    expect(outcome.rejectedReplies).toBe(2);
    expect(outcome.rejections[0]?.problems[0]).toMatch(/tool "x" does not exist/);
    expect(outcome.rejections[0]?.reply).toBe('x({})');
    expect(outcome.rejections[1]?.problems.join(' ')).toContain('sample');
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
    replies: readonly ScriptedReply[],
    cuts = 1,
  ): {
    adapter: LlmAdapter;
    calls: (readonly AdapterMessage[])[];
    requests: (ToolRequest | undefined)[];
  } {
    const calls: (readonly AdapterMessage[])[] = [];
    const requests: (ToolRequest | undefined)[] = [];
    const scripted = new ScriptedAdapter(replies);
    const adapter: LlmAdapter = {
      complete: () => Promise.reject(new Error('not the text path')),
      completeWithTools: (system, messages, request) => {
        calls.push([...messages]);
        requests.push(request);
        if (calls.length >= cutCall && calls.length < cutCall + cuts) {
          return Promise.reject(
            new LlmError('truncated', 'reply cut at the 16000-token cap (a thinking runaway)'),
          );
        }
        return scripted.completeWithTools(system, messages, request);
      },
    };
    return { adapter, calls, requests };
  }

  /** An adapter whose first `cuts` replies hit the provider's cap, then the script. */
  function cutThenScripted(cuts: number, replies: readonly ScriptedReply[]) {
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

  /** The last turn as the model reads it: a tool result's content, or the text. */
  function lastText(messages: readonly AdapterMessage[]): string {
    const last = messages.at(-1);
    return last?.toolResult?.content ?? last?.text ?? '';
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
    expect(error.message).toMatch(/no tool call/);
    expect(error.problems).toEqual([TEXT_REPLY_PROBLEM]);
    expect(adapter.calls).toHaveLength(3);
    expect(adapter.calls.every((call) => call.system === SYSTEM)).toBe(true);
    const third = callMessages(adapter, 2);
    expect(third[0]).toEqual({ role: 'user', text: QUESTION });
    expect(third).toHaveLength(5);
    expect(third.at(-2)).toEqual({ role: 'assistant', text: 'not json 2' });
    expect(third.at(-1)?.role).toBe('user');
    expect(third.at(-1)?.toolResult).toBeUndefined();
    expect(lastText(third)).toMatch(/no tool call/);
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
      sample: { n: 17, unit: 'runs', slice: 'Brooklyn' },
      caveats: ['one week'],
    });
    const replies = [queryReply(ZONE_SQL), queryReply(COUNT_SQL), answerCall(answer)];
    const adapter = new ScriptedAdapter(replies);

    // Act
    const outcome = await runTurn(turn(adapter, { history }));

    // Assert: the outcome carries the answer with its computed word (Brooklyn, 17, is thick)
    expect(outcome.answer).toEqual({ ...answer, trust: 'solid', thinShare: null });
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
    expect(third[1]?.toolCall).toMatchObject({ name: 'query', input: { sql: ZONE_SQL } });
    expect(third[3]?.toolCall).toMatchObject({ name: 'query', input: { sql: COUNT_SQL } });
    const [q1, q2] = outcome.queries;
    if (q1 === undefined || q2 === undefined) throw new Error('two queries expected');
    expect(third[2]?.toolResult).toEqual({
      callId: third[1]?.toolCall?.id,
      content: renderToolResult(q1),
      isError: false,
    });
    expect(third[4]?.toolResult?.content).toBe(renderToolResult(q2));
    const q1Result: unknown = JSON.parse(third[2]?.toolResult?.content ?? '');
    expect(q1Result).toMatchObject({ id: 'q1' });
    expect((q1Result as { rows: unknown[] }).rows).toContainEqual({
      dropoff_zone: 'Brooklyn',
      n: 17,
    });
    expect(JSON.parse(third[4]?.toolResult?.content ?? '')).toMatchObject({
      id: 'q2',
      rows: [{ n: 61 }],
    });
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
    expect(third.at(-2)?.toolCall?.name).toBe('answer');
    expect(lastText(third)).toContain('Flushing');
    expect(lastText(third)).toMatch(/thin/);
  });

  it('refuses an answer given before any query ran, sends the model to query first, then accepts the answer that follows the query', async () => {
    // Arrange: Q7's shape (answered no call on the first call), then the query, then an ungrounded answer
    const early = answerReply({ evidence: [] });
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
    expect(second.at(-2)?.toolCall?.name).toBe('answer');
    expect(lastText(second)).toMatch(/no query/);
    expect(lastText(second)).toMatch(/query first/);
  });

  it('three answers before any query ran exhaust the turn with the no-query problem, every rejection kept', async () => {
    // Arrange
    const early = answerReply({ evidence: [] });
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
    // Arrange: a zone query, an answer stating the single-run-zone count it counted
    // itself (the count the golden data gives, read here so the test states the
    // truth), a count query, then the same answer citing both
    const oneRunCount = db.runQuery(ONE_RUN_ZONE_COUNT_SQL);
    if (!oneRunCount.ok) throw new Error(oneRunCount.message);
    const thinZones = String(oneRunCount.rows[0]?.['n']);
    expect(Number(thinZones)).toBeGreaterThan(0);
    const text = `Brooklyn leads. ${thinZones} zones saw a single run.`;
    const adapter = new ScriptedAdapter([
      'not json',
      queryReply(ZONE_SQL),
      answerReply({ answer: text, evidence: ['q1'] }),
      queryReply(ONE_RUN_ZONE_COUNT_SQL),
      answerReply({ answer: text, evidence: ['q1', 'q2'] }),
    ]);

    // Act
    const outcome = await runTurn(turn(adapter));

    // Assert
    expect(outcome.rejectedReplies).toBe(2);
    expect(outcome.rejections).toHaveLength(2);
    expect(outcome.rejections[0]?.problems[0]).toMatch(/no tool call/);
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

describe('the trust line (side findings of the whole-prompt review, 2026-11-08)', () => {
  it('a sample of one reads in the singular: 1 day, 1 trip, never "1 days" (Q8 of the phase 4 run)', () => {
    expect(sampleTextOf({ n: 1, unit: 'days', slice: 'started at 2 PM or later' })).toBe(
      '1 day (started at 2 PM or later)',
    );
    expect(sampleTextOf({ n: 1, unit: 'trips', slice: '' })).toBe('1 trip');
    expect(sampleTextOf({ n: 0, unit: 'days', slice: '' })).toBe('0 days');
    expect(sampleTextOf({ n: 22, unit: 'days', slice: 'days with online time' })).toBe(
      '22 days (days with online time)',
    );
  });

  it('"$0" is grounded only by a zero cell of a money column: a zero median wait does not carry it (Q18 of the phase 4 run: "The average is $0 in money terms"), a zero tip does', () => {
    // Arrange: Q18's shape, a wait aggregate whose median is 0 minutes; and a tips cell of 0 cents
    const waits = executed(
      'q1',
      okGuarded([{ time_of_day: 'lunch', n: 57, avg_wait: 4.68, med_wait: 0 }], 'n'),
    );
    const tips = executed('q1', okGuarded([{ type: 'Courier', n: 28, tip_cents: 0 }], 'n'));
    const sample: AnswerSample = { n: 57, unit: 'waits', slice: 'lunch' };

    // Act
    const nonsense = checkAnswer(
      answerOf({
        answer:
          'The median wait at lunch is 0 minutes. The average is $0 in money terms but 4.68 minutes.',
        evidence: ['q1'],
        sample,
      }),
      [waits],
      QUESTION_TEXT,
    );
    const zeroTips = checkAnswer(
      answerOf({
        answer: 'Courier trips tipped $0 over 28 trips.',
        evidence: ['q1'],
        sample: { n: 28, unit: 'trips', slice: 'Courier' },
      }),
      [tips],
      QUESTION_TEXT,
    );

    // Assert
    expect(problemsOf(nonsense).join(' ')).toMatch(/"\$0"/);
    expect(zeroTips.ok).toBe(true);
  });
});

describe('review follow-ups of 2026-11-08', () => {
  it('a zero hour count never grounds "$0" (shift_rain_hours is 0 on every dry shift); a zero total does', () => {
    // Arrange
    const dryShift = executed(
      'q1',
      okGuarded([{ day: 'Mon', n_days: 4, shift_rain_hours: 0 }], 'n_days'),
    );
    const total = executed('q1', okGuarded([{ type: 'Courier', n: 28, total: 0 }], 'n'));

    // Act
    const rain = checkAnswer(
      answerOf({
        answer: 'Promotions added $0 on dry Mondays.',
        evidence: ['q1'],
        sample: { n: 4, unit: 'days', slice: 'dry Mondays' },
      }),
      [dryShift],
      QUESTION_TEXT,
    );
    const zeroTotal = checkAnswer(
      answerOf({
        answer: 'Courier trips paid $0 in all.',
        evidence: ['q1'],
        sample: { n: 28, unit: 'trips', slice: 'Courier' },
      }),
      [total],
      QUESTION_TEXT,
    );

    // Assert
    expect(problemsOf(rain).join(' ')).toMatch(/"\$0"/);
    expect(zeroTotal.ok).toBe(true);
  });

  it('an undeclined answer printed from a listing (no count column) is sent back naming the missing count, not a thin count', () => {
    // Arrange: a long run listed with no n, its pay printed; the sample from a thick count beside it
    const listing = executed(
      'q1',
      okGuarded([{ run_id: 7, total_cents: 2150 }], null),
      'SELECT run_id, total_cents FROM runs WHERE miles >= 15',
    );
    const count = executed(
      'q2',
      okGuarded([{ n: 18 }], 'n'),
      'SELECT COUNT(*) AS n FROM runs WHERE miles >= 15',
    );

    // Act
    const check = checkAnswer(
      answerOf({
        answer: 'Your longest run paid $21.50.',
        evidence: ['q1', 'q2'],
        sample: { n: 18, unit: 'runs', slice: 'runs of 15 miles or more' },
      }),
      [listing, count],
      QUESTION_TEXT,
    );

    // Assert
    const problems = problemsOf(check).join(' ');
    expect(problems).toMatch(/no count column/);
    expect(problems).toMatch(/COUNT\(\*\) AS n/);
    expect(problems).not.toMatch(/every row the answer rests on is thin/);
  });

  it('every sample unit is a plain plural in s, the premise the singular trust line rests on', () => {
    for (const unit of SAMPLE_UNITS) expect(`${unit.slice(0, -1)}s`).toBe(unit);
  });
});
