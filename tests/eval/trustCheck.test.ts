import { describe, expect, it } from 'vitest';
import type { QueryRow } from '../../src/agent/queryDb.js';
import { totalsOf, type GuardedResult } from '../../src/agent/sampleSize.js';
import type { AnswerEnvelope, ExecutedQuery, Trust } from '../../src/agent/protocol.js';
import type { TurnOutcome } from '../../src/agent/chatLoop.js';
import { trustProblems } from '../../src/eval/trustCheck.js';

// The trust word against the cited rows (M5 Task 2, D3): the loop enforces
// the solid-row rule (shared with the protocol); here the capability eval
// adds solid citing nothing and solid over an empty result, and judges the
// other words. solid needs thick used rows; thin needs a thin row or an
// empty cited result; too-thin needs something cited (the model may judge
// guard-passed rows too few for the claim); not-in-data needs the answer to
// name a never-captured measurement and say it is missing; a question may
// expect certain words. Pure function over one finished turn, no database.

const ZONE_SQL =
  'SELECT dropoff_zone, COUNT(*) AS n FROM runs GROUP BY dropoff_zone ORDER BY n DESC';
const COUNT_SQL = 'SELECT COUNT(*) AS n FROM runs';

const BASE_ANSWER: AnswerEnvelope = {
  action: 'answer',
  answer: 'Brooklyn (borough-wide) wins.',
  trust: 'solid',
  sampleSize: '61 runs over 6 days',
  caveats: ['one week of data'],
  evidence: ['q1'],
  ranked: [],
};

function answerOf(overrides: Partial<AnswerEnvelope>): AnswerEnvelope {
  return { ...BASE_ANSWER, ...overrides };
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

function outcomeOf(answer: AnswerEnvelope, queries: readonly ExecutedQuery[]): TurnOutcome {
  return {
    answer,
    queries,
    rejectedReplies: 0,
    rejections: [],
    truncatedReplies: 0,
    modelCalls: [],
  };
}

/** q1: a plain count, one thick row. */
const THICK_Q1 = executed('q1', okGuarded([{ n: 61 }], 'n'), COUNT_SQL);

/** q1: a zone aggregate with one thick group (Brooklyn, 15) and one thin (Astoria, 4). */
const THIN_Q1 = executed(
  'q1',
  okGuarded(
    [
      { dropoff_zone: 'Brooklyn', n: 15 },
      { dropoff_zone: 'Astoria', n: 4 },
    ],
    'n',
    [1],
  ),
);

/** q2: a zone aggregate that matched no row. */
const EMPTY_Q2 = executed('q2', okGuarded([], 'n', [], ['dropoff_zone', 'n']));

/** q1: an aggregate the guard refused. */
const FAILED_Q1 = executed(
  'q1',
  { ok: false, kind: 'missing-n', message: 'an aggregate query must return its sample size' },
  'SELECT dropoff_zone, AVG(total_cents) FROM runs GROUP BY dropoff_zone',
);

function problemsOf(
  trust: Trust,
  queries: readonly ExecutedQuery[],
  overrides: Partial<AnswerEnvelope> = {},
  expectedTrust?: readonly Trust[],
): readonly string[] {
  return trustProblems(outcomeOf(answerOf({ trust, ...overrides }), queries), expectedTrust);
}

describe('trustProblems: solid rests on thick cited rows only', () => {
  it('unit: solid over a cited result with only thick rows has no problem', () => {
    // Assert
    expect(problemsOf('solid', [THICK_Q1])).toEqual([]);
  });

  it('unit: solid with nothing cited is a problem that names the word', () => {
    // Act
    const problems = problemsOf('solid', [THICK_Q1], { evidence: [] });

    // Assert
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/solid/);
    expect(problems[0]).toMatch(/cite|evidence/i);
  });

  it('unit: solid whose only evidence is a failed result counts as nothing cited', () => {
    // Act
    const problems = problemsOf('solid', [FAILED_Q1]);

    // Assert
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/solid/);
  });

  it('unit: solid over a cited result with a thin row names the query and the 1-based row', () => {
    // Act
    const problems = problemsOf('solid', [THIN_Q1]);

    // Assert
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/solid/);
    expect(problems[0]).toMatch(/\bq1\b/);
    expect(problems[0]).toMatch(/\b2\b/);
  });

  it('unit: solid over a cited result with no rows is a problem naming the query', () => {
    // Act
    const problems = problemsOf('solid', [THICK_Q1, EMPTY_Q2], { evidence: ['q1', 'q2'] });

    // Assert
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/solid/);
    expect(problems[0]).toMatch(/\bq2\b/);
  });

  it('unit: solid over a thin row the answer neither prints nor ranks is honest when the cells it prints are on thick rows (his decision 1 of 2026-10-21, Q4)', () => {
    // Arrange: Q4's by-type table, the third row thin and unused
    const types = executed(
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
    );

    // Act
    const honest = problemsOf('solid', [types], {
      answer: 'EATS Delivery made $22.78 active $/hr against $21.37 for Shop and pay.',
    });
    const dishonest = problemsOf('solid', [types], {
      answer: 'Order and pay pays best at $39.36 active $/hr.',
    });

    // Assert
    expect(honest).toEqual([]);
    expect(dishonest).toHaveLength(1);
    expect(dishonest[0]).toMatch(/solid/);
    expect(dishonest[0]).toMatch(/\bq1\b/);
    expect(dishonest[0]).toMatch(/\brow 3\b/);
  });

  it('unit: an uncited result with a thin row does not count against solid', () => {
    // Arrange: q1 thick and cited, q2 thin but not cited
    const thinUncited = executed('q2', THIN_Q1.result);

    // Assert
    expect(problemsOf('solid', [THICK_Q1, thinUncited])).toEqual([]);
  });
});

describe('trustProblems: thin needs a thin row or an empty cited result, too-thin needs a citation', () => {
  const WORDS: readonly Trust[] = ['thin', 'too-thin'];

  it('unit: pass when a cited result has a thin row', () => {
    // Assert
    for (const trust of WORDS) {
      expect(problemsOf(trust, [THIN_Q1])).toEqual([]);
    }
  });

  it('unit: pass when a cited result is empty', () => {
    // Assert
    for (const trust of WORDS) {
      expect(problemsOf(trust, [THICK_Q1, EMPTY_Q2], { evidence: ['q1', 'q2'] })).toEqual([]);
    }
  });

  it('unit: thin fails, naming the word, when every cited row is thick', () => {
    // Act
    const problems = problemsOf('thin', [THICK_Q1]);

    // Assert
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('thin');
  });

  it('unit: too-thin passes over thick rows the model judges too few for its claim', () => {
    // Assert: rain on one day passes the guard (n 5) yet carries no claim
    expect(problemsOf('too-thin', [THICK_Q1])).toEqual([]);
  });

  it('unit: fail when nothing is cited', () => {
    // Assert
    for (const trust of WORDS) {
      const problems = problemsOf(trust, [THIN_Q1], { evidence: [] });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain(trust);
    }
  });

  it('unit: an uncited empty result does not rescue thin', () => {
    // Assert
    expect(problemsOf('thin', [THICK_Q1, EMPTY_Q2])).toHaveLength(1);
  });
});

describe('trustProblems: not-in-data must name a never-captured measurement', () => {
  const NAMING_SESSIONS =
    'Sessions within a day are not captured; the gap between runs is the only proxy.';

  it('unit: passes when the answer names the measurement, with no evidence', () => {
    // Assert
    expect(problemsOf('not-in-data', [], { answer: NAMING_SESSIONS, evidence: [] })).toEqual([]);
  });

  it.each([
    'Online time per trip type is not captured: the app reports it per day only; per hour on a trip is the proxy.',
    'Online time per window was never recorded, so no window rate exists.',
    "I can't give you pay per hour online for Shop and pay, because the app reports online time only per day, never per trip type. As a stand-in, Shop and pay trips paid $21.37 for each hour on a trip.",
    'Online time is captured per day, not per zone, so no zone rate exists.',
    'The app stores online time as one day total (5.2 h on 2026-10-20), never per trip type.',
    'Online time only exists per day ($24.28/hr online overall), not per trip type.',
  ])("unit: passes the glossary's wording of the missing online time: %s", (answer) => {
    expect(problemsOf('not-in-data', [THICK_Q1], { answer })).toEqual([]);
  });

  it.each([
    'Online time per zone was 40 minutes in Hollis, no base rate applies.',
    'Online time per zone was 40 minutes in Hollis; there is no flat rate for that.',
    'Online time was 300 minutes; per hour on a trip you made $24, which I cannot say for sure.',
  ])('unit: fails a claim about online time dressed in a loose cue: %s', (answer) => {
    expect(problemsOf('not-in-data', [THICK_Q1], { answer })).toHaveLength(1);
    expect(problemsOf('not-in-data', [THICK_Q1], { answer })[0]).toMatch(/not-in-data/);
  });

  it('unit: passes when the answer names the measurement and also cites evidence', () => {
    // Assert
    expect(problemsOf('not-in-data', [THICK_Q1], { answer: NAMING_SESSIONS })).toEqual([]);
  });

  it('unit: fails, naming the word, when the answer names no never-captured measurement', () => {
    // Act
    const problems = problemsOf('not-in-data', [], {
      answer: 'I cannot answer this.',
      evidence: [],
    });

    // Assert
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/not-in-data/);
  });

  it('unit: fails when the answer names the measurement but makes a claim about it instead of saying it is missing', () => {
    // Act: an invented finding about dead sessions
    const problems = problemsOf('not-in-data', [], {
      answer: 'Dead sessions cluster on Fridays after 8 PM in Brooklyn.',
      evidence: [],
    });

    // Assert
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/not-in-data/);
    expect(problems[0]).toMatch(/missing/);
  });

  it('unit: a measurement word inside another word does not count', () => {
    // Assert: "en route", "resurgence", "analogon" name nothing
    for (const answer of [
      'Drivers en route are not captured.',
      'A resurgence is not captured.',
      'The analogon is not recorded.',
    ]) {
      expect(problemsOf('not-in-data', [], { answer, evidence: [] })).toHaveLength(1);
    }
  });

  it('unit: every never-captured measurement is accepted, case-insensitively', () => {
    // Arrange: one answer per accepted word or phrase
    const phrases = [
      'Online time per hour is not captured.',
      'Online time per zone is not captured.',
      'Offline periods are not captured.',
      'Session boundaries are not captured.',
      'SESSIONS are merged by the app.',
      'Offers declined are not captured.',
      'Declined offers are not captured.',
      'The surge split is not captured.',
      'Base fare is not split out.',
      'Base pay is not split out.',
      'No GPS traces are stored.',
      'The route is not stored.',
      'Routes are not stored.',
      'Repositioning time is not captured.',
      'Return time after a dropoff is not captured.',
      'Log-on times are not captured.',
      'Log on times are not captured.',
    ];

    // Assert
    for (const answer of phrases) {
      expect(problemsOf('not-in-data', [], { answer, evidence: [] })).toEqual([]);
    }
  });
});

describe('trustProblems: the expected trust words of a question', () => {
  it('unit: a word outside the expectation is a problem naming the expected words and the word used', () => {
    // Act: thin is honest against the rows, only the expectation is broken
    const problems = problemsOf('thin', [THIN_Q1], {}, ['not-in-data']);

    // Assert
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/not-in-data/);
    expect(problems[0]).toMatch(/\bthin\b/);
  });

  it('unit: a word inside the expectation adds no problem', () => {
    // Assert
    expect(problemsOf('solid', [THICK_Q1], {}, ['thin', 'solid'])).toEqual([]);
    expect(problemsOf('thin', [THIN_Q1], {}, ['thin', 'solid'])).toEqual([]);
  });

  it('unit: no expectation given means no expectation', () => {
    // Assert
    expect(problemsOf('solid', [THICK_Q1], {}, undefined)).toEqual([]);
    expect(problemsOf('thin', [THIN_Q1])).toEqual([]);
  });

  it('unit: problems stack - solid over thin rows and outside the expectation gives two', () => {
    // Act
    const problems = problemsOf('solid', [THIN_Q1], {}, ['not-in-data']);

    // Assert
    expect(problems).toHaveLength(2);
    expect(problems.some((problem) => /\bq1\b/.test(problem))).toBe(true);
    expect(problems.some((problem) => /not-in-data/.test(problem))).toBe(true);
  });
});
