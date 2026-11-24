import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { renderDetails, runTurn, TurnError, type TurnOptions } from '../../src/agent/chatLoop.js';
import { buildSystemPrompt } from '../../src/agent/prompts.js';
import type { AnswerEnvelope } from '../../src/agent/protocol.js';
import type { QueryDb } from '../../src/agent/queryDb.js';
import {
  dayAskedOf,
  RECOMMEND_TOOL_NAME,
  recommendResultOf,
} from '../../src/recommend/chatTool.js';
import { recommendationOf } from '../../src/recommend/recommendation.js';
import { answerCall, ScriptedAdapter, type ScriptedToolCall } from '../agent/scriptedAdapter.js';
import { openRecordDb } from './recordFixture.js';

// Chat reaches the recommendation (M7 PR 2): one more tool beside query
// and answer. It returns what `recommend` prints as one result table, so
// the answer checks that hold a query's cells hold these too: every number
// a cell, a sample that is a count cell, a row he should not rank marked
// thin.

const A_SATURDAY = '2026-04-18';
/** Friday 2026-04-17, 3 PM in New York. */
const A_FRIDAY_AFTERNOON = (): Date => new Date('2026-04-17T19:00:00Z');

function recommendCall(day: string): ScriptedToolCall {
  return { tool: RECOMMEND_TOOL_NAME, input: { day } };
}

describe('the day he means', () => {
  it('reads today and tomorrow on his 4 AM day, a day of the week as the next one from today, and a date as it is', () => {
    const asked = (day: string): string => dayAskedOf(day, A_FRIDAY_AFTERNOON);

    expect(asked('today')).toBe('2026-04-17');
    expect(asked('tomorrow')).toBe(A_SATURDAY);
    expect(asked('Saturday')).toBe(A_SATURDAY);
    expect(asked('sat')).toBe(A_SATURDAY);
    expect(asked('Friday')).toBe('2026-04-17');
    expect(asked('Thursday')).toBe('2026-04-23');
    expect(asked('2026-05-02')).toBe('2026-05-02');
    // 3 AM on Saturday is still Friday on his day.
    expect(dayAskedOf('today', () => new Date('2026-04-18T07:00:00Z'))).toBe('2026-04-17');
  });

  it('refuses what is not a day', () => {
    expect(() => dayAskedOf('next week', A_FRIDAY_AFTERNOON)).toThrow(
      'day "next week" is not a day: give today, tomorrow, a day of the week, or a date as YYYY-MM-DD',
    );
  });
});

describe('the recommendation as a result the answer checks read', () => {
  let db: QueryDb;
  beforeAll(() => {
    db = openRecordDb();
  });
  afterAll(() => {
    db.close();
  });

  it('is one table, a line a row: the group first, trips or days in n, the rate in cents', () => {
    const result = recommendResultOf(recommendationOf(db, A_SATURDAY));

    expect(result.columns.slice(0, 5)).toStrictEqual([
      'line',
      'n',
      'counted',
      'section',
      'per_hr_cents',
    ]);
    expect(result.countColumn).toBe('n');
    expect(
      result.rows.map((row) => [row.line, row.n, row.counted, row.per_hr_cents]),
    ).toStrictEqual([
      ['Saturday', 4, 'days', 2200],
      ['all days', 13, 'days', 2000],
      ['morning (4-10)', 12, 'trips', 2400],
      ['lunch (11-13)', 6, 'trips', 2000],
      ['afternoon (14-16)', 3, 'trips', null],
      ['dinner (17-20)', 7, 'trips', 2800],
      ['Forest Hills (neighborhood)', 7, 'trips', 3000],
      ['Brooklyn (borough-wide: the whole borough as one zone)', 7, 'trips', 2800],
      ['Astoria (neighborhood)', 15, 'trips', 2400],
      ['rain', 19, 'trips', 2523],
      ['dry', 22, 'trips', 2482],
      ['record', 13, 'days', null],
    ]);
    expect(result.rows[0]).toMatchObject({ section: 'the day', place: 1, ranked_among: 3 });
    expect(result.rows[2]).toMatchObject({
      section: 'when',
      place: 1,
      waits: 8,
      median_wait_min: 11,
    });
    // Lunch rests on 4 waits: too few for a wait to be said.
    expect(result.rows[3]).toMatchObject({ place: 2, waits: null, median_wait_min: null });
    expect(result.rows.at(-1)).toMatchObject({
      section: 'how sure',
      record_trips: 41,
      age_days: 7,
      recent_weeks: 4,
    });
  });

  it('marks thin the rows he should not rank: a time with too few trips that day, a time left out, and nothing else', () => {
    const result = recommendResultOf(recommendationOf(db, A_SATURDAY));

    expect(result.thinRows.map((index) => result.rows[index]?.line)).toStrictEqual([
      'afternoon (14-16)',
      'dinner (17-20)',
    ]);
    expect(result.rows[5]?.note).toBe(
      'left out of the ranking: 0 trips in the last 4 worked weeks; report it, never rank it',
    );
    // A thin row carries no small number an answer could print by chance.
    expect(result.rows[5]).toMatchObject({ place: null, waits: null, median_wait_min: null });
  });

  it('marks a day of the week that cannot be rated thin, with no rate and no place', () => {
    const result = recommendResultOf(recommendationOf(db, '2026-04-13'));

    expect(result.rows[0]).toMatchObject({ line: 'Monday', n: 1, per_hr_cents: null, place: null });
    expect(result.thinRows).toContain(0);
  });

  describe('in a turn', () => {
    const QUESTION = 'Should I go out Saturday?';
    const turn = (adapter: ScriptedAdapter): TurnOptions => ({
      adapter,
      db,
      system: buildSystemPrompt(),
      history: [],
      question: QUESTION,
      now: A_FRIDAY_AFTERNOON,
    });
    const answer = (change: Partial<AnswerEnvelope> = {}): ScriptedToolCall =>
      answerCall({
        action: 'answer',
        answer:
          'Saturdays pay $22.00 for each hour online over 4 days. Of the times you drive now, morning paid $24.00 an hour on a trip over 12 trips and lunch $20.00 over 6. No time is picked for you yet.',
        sample: { n: 4, unit: 'days', slice: 'Saturdays' },
        missing: null,
        declined: false,
        caveats: [],
        evidence: ['q1'],
        ranked: [],
        ...change,
      });

    it('hands the model the recommend tool beside query and answer, and takes an answer that rests on its rows', async () => {
      const adapter = new ScriptedAdapter([recommendCall('Saturday'), answer()]);

      const outcome = await runTurn(turn(adapter));

      expect(adapter.calls[0]?.request?.tools.map((tool) => tool.name)).toStrictEqual([
        'query',
        RECOMMEND_TOOL_NAME,
        'answer',
      ]);
      expect(outcome.answer.trust).toBe('solid');
      expect(outcome.queries.map((query) => [query.id, query.sql])).toStrictEqual([
        ['q1', 'recommend(2026-04-18)'],
      ]);
      const sentBack = adapter.calls[1]?.messages.at(-1)?.toolResult?.content ?? '';
      expect(sentBack).toContain('"line":"morning (4-10)"');
      expect(sentBack).toContain('"thinRowPositions":[5,6]');
      // What `why` shows him: the recommendation as the evidence, by name.
      expect(renderDetails(outcome)).toContain('q1 (12 rows, thin: 5, 6): recommend(2026-04-18)');
    });

    it('refuses an answer that ranks a time left out, and one that prints a figure no row carries', async () => {
      const ranksDinner = new ScriptedAdapter([
        recommendCall('Saturday'),
        answer({ ranked: [{ group: 'dinner (17-20)', n: 7 }] }),
        answer(),
      ]);
      const madeUp = new ScriptedAdapter([
        recommendCall('Saturday'),
        answer({ answer: 'Saturdays pay $31.50 for each hour online over 4 days.' }),
        answer(),
      ]);

      const first = await runTurn(turn(ranksDinner));
      const second = await runTurn(turn(madeUp));

      expect(first.rejections.map((rejection) => rejection.problems)).toStrictEqual([
        ['ranked group "dinner (17-20)" with n 7 is thin: it may be reported, not ranked'],
      ]);
      expect(second.rejections[0]?.problems[0]).toContain('the answer states "$31.50"');
    });

    it('sends back a day it cannot read, and counts a recommendation against the queries of the turn', async () => {
      const unreadable = new ScriptedAdapter([
        recommendCall('next week'),
        recommendCall('Saturday'),
        answer({ evidence: ['q1'] }),
      ]);
      const spent = new ScriptedAdapter([recommendCall('Saturday'), recommendCall('Sunday')]);

      const outcome = await runTurn(turn(unreadable));
      const error: unknown = await runTurn({ ...turn(spent), maxQueries: 1, maxAttempts: 1 }).catch(
        (rejection: unknown) => rejection,
      );

      expect(outcome.rejections[0]?.problems).toStrictEqual([
        'day "next week" is not a day: give today, tomorrow, a day of the week, or a date as YYYY-MM-DD',
      ]);
      expect(error).toBeInstanceOf(TurnError);
      expect((error as TurnError).rejections[0]?.problems).toStrictEqual([
        'query budget of 1 queries per turn is spent; answer now',
      ]);
    });
  });

  it('tells the model when to reach for it: a day he means to go out on, not a question about his record', () => {
    const system = buildSystemPrompt();

    expect(system).toContain('Going out on a day.');
    expect(system).toContain('You work through three tools');
  });
});
