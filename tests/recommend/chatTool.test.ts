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
// and answer. It returns what `recommend` works out as one result table,
// so the answer checks that hold a query's cells hold these too: every
// number a cell, a sample that is a count cell, a row he should not rank
// marked thin.

const A_SATURDAY = '2026-04-18';
/** Friday 2026-04-17, 3 PM in New York. */
const A_FRIDAY_AFTERNOON = (): Date => new Date('2026-04-17T19:00:00Z');

function recommendCall(day: string): ScriptedToolCall {
  return { tool: RECOMMEND_TOOL_NAME, input: { day } };
}

describe('the day he means', () => {
  const asked = (day: string): string => dayAskedOf(day, A_FRIDAY_AFTERNOON);

  it('reads today and tomorrow on his 4 AM day, a day of the week as the next one from today, and a date as it is', () => {
    expect(asked('today')).toBe('2026-04-17');
    expect(asked('tonight')).toBe('2026-04-17');
    expect(asked('tomorrow')).toBe(A_SATURDAY);
    expect(asked('Saturday')).toBe(A_SATURDAY);
    expect(asked('Friday')).toBe('2026-04-17');
    expect(asked('Thursday')).toBe('2026-04-23');
    expect(asked('2026-05-02')).toBe('2026-05-02');
    // 3 AM on Saturday is still Friday on his day.
    expect(dayAskedOf('today', () => new Date('2026-04-18T07:00:00Z'))).toBe('2026-04-17');
  });

  it('takes a day of the week the ways he says it: short, plural, with "this"', () => {
    for (const day of ['sat', 'Sat.', 'Saturdays', 'this Saturday', ' saturday ']) {
      expect(asked(day)).toBe(A_SATURDAY);
    }
    expect(asked('thurs')).toBe('2026-04-23');
    expect(asked('weds')).toBe('2026-04-22');
    expect(asked('tues')).toBe('2026-04-21');
  });

  it('refuses what is not a day, a date the calendar does not have, and a day already past, each by name', () => {
    const NOT_A_DAY =
      'is not a day: give today, tomorrow, a day of the week, or a date as YYYY-MM-DD';

    expect(() => asked('next week')).toThrow(`day "next week" ${NOT_A_DAY}`);
    expect(() => asked('s')).toThrow(`day "s" ${NOT_A_DAY}`);
    // "Next Saturday" may be tomorrow or the one after: he says which.
    expect(() => asked('next Saturday')).toThrow(`day "next Saturday" ${NOT_A_DAY}`);
    for (const date of ['2026-02-30', '2026-04-31', '2026-13-01']) {
      expect(() => asked(date)).toThrow(`day "${date}" ${NOT_A_DAY}`);
    }
    expect(() => asked('2026-04-16')).toThrow(
      'day "2026-04-16" is before today, Friday 2026-04-17: give the day he means to go out on',
    );
    expect(() => asked('x'.repeat(200))).toThrow(`day "${'x'.repeat(80)}..." ${NOT_A_DAY}`);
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
  const tableOf = (forDate: string, source: QueryDb = db) =>
    recommendResultOf(recommendationOf(source, forDate));

  it('is one table, a line a row: the name first, its count in n, and no figure but a rate or a share outside n', () => {
    const result = tableOf(A_SATURDAY);

    expect(result.columns).toStrictEqual([
      'line',
      'n',
      'counted',
      'section',
      'per_hr_cents',
      'with_promotions_per_hr_cents',
      'promotions_percent',
      'zone_quality',
      'note',
    ]);
    expect(result.countColumn).toBe('n');
    expect(result.totals).toBeNull();
    expect(
      result.rows.map((row) => [row.line, row.n, row.counted, row.per_hr_cents]),
    ).toStrictEqual([
      ['Saturday', 4, 'days', 2200],
      ['days of the week with enough days to rate', 3, 'days of the week', null],
      ['all days', 13, 'days', 2000],
      ['morning', 12, 'trips', 2400],
      ['lunch', 6, 'trips', 2000],
      ['afternoon', 3, 'trips', null],
      ['dinner', 7, 'trips', 2800],
      ['Forest Hills', 7, 'trips', 3000],
      ['Brooklyn', 7, 'trips', 2800],
      ['Astoria', 15, 'trips', 2400],
      ['record', 13, 'days', null],
      ['trips on record', 41, 'trips', null],
      ['days the record stops before that day', 7, 'days', null],
      ['worked weeks "drives now" reads', 4, 'weeks', null],
    ]);
  });

  it('says in words what a number would only blur: the place of a line, how fine a zone is, which rate a row holds', () => {
    const rows = tableOf(A_SATURDAY).rows;
    const noteOf = (name: string): unknown => rows.find((row) => row.line === name)?.note;

    expect(noteOf('days of the week with enough days to rate')).toBe(
      'Saturday is 1st of them, by pay for each hour online without promotions',
    );
    expect(noteOf('morning')).toBe(
      'a time of day he drives now, 1st of them on Saturdays by pay for each hour on a trip',
    );
    expect(noteOf('dinner')).toBe(
      'left out of the ranking: too few trips in his last worked weeks; report it, never rank it',
    );
    expect(rows.find((row) => row.line === 'Brooklyn')).toMatchObject({
      zone_quality: 'borough-wide',
      note: '2nd of the zones orders went to, over his whole record, by pay for each hour on a trip: where orders ended, not where to wait',
    });
    // A note prints no figure an answer could lift: only a place in words and a date.
    const lifted = (note: unknown): string =>
      String(note).replace(/\b\d(?:st|nd|rd|th)\b|\d{4}-\d{2}-\d{2}/g, '');
    expect(rows.filter((row) => /\d/.test(lifted(row.note)))).toStrictEqual([]);
  });

  it('carries what promotions added beside a day that had them', () => {
    expect(tableOf('2026-04-15').rows[0]).toMatchObject({
      line: 'Wednesday',
      per_hr_cents: 1800,
      with_promotions_per_hr_cents: 2500,
      promotions_percent: 28,
      note: "pay for each hour online on that day of the week WITHOUT promotions (per_hr_online_no_promo); with_promotions_per_hr_cents is the same with them, promotions_percent their share of that day of the week's pay",
    });
  });

  it('marks thin the rows he should not rank: a time with too few trips that day, a time left out, a day of the week or a record with too few days', () => {
    const thinOf = (result: ReturnType<typeof tableOf>): unknown[] =>
      result.thinRows.map((index) => result.rows[index]?.line);
    const twoDays = openRecordDb({
      withoutDays: [
        '2026-03-04',
        '2026-03-06',
        '2026-03-11',
        '2026-03-13',
        '2026-03-14',
        '2026-03-18',
        '2026-03-25',
        '2026-03-28',
        '2026-04-03',
        '2026-04-06',
        '2026-04-10',
      ],
    });
    try {
      expect(thinOf(tableOf(A_SATURDAY))).toStrictEqual(['afternoon', 'dinner']);
      expect(thinOf(tableOf('2026-04-13'))).toStrictEqual(['Monday', 'dinner']);
      expect(tableOf('2026-04-13').rows[0]).toMatchObject({ n: 1, per_hr_cents: null });
      // A record of 2 days: no day of the week, and not the record itself.
      expect(thinOf(tableOf(A_SATURDAY, twoDays))).toEqual(
        expect.arrayContaining(['Saturday', 'all days', 'record']),
      );
    } finally {
      twoDays.close();
    }
  });

  it('gives days landed with no online minutes their own count rows, and reads the all-days rate over the days that have them', () => {
    const untimed = openRecordDb({ withoutMinutes: ['2026-04-06', '2026-04-10', '2026-04-11'] });
    try {
      const rows = tableOf(A_SATURDAY, untimed).rows.map((row) => [row.line, row.n, row.counted]);

      expect(rows).toContainEqual(['Saturday', 3, 'days']);
      expect(tableOf(A_SATURDAY, untimed).rows[0]?.note).toBe(
        'too few Saturdays with online minutes to rate (n counts those; the Saturdays with no online minutes have their own row): report both counts, never rate it',
      );
      expect(rows).toContainEqual(['all days', 10, 'days']);
      expect(rows).toContainEqual(['Saturdays with no online minutes', 1, 'days']);
      expect(rows).toContainEqual(['record', 13, 'days']);
      expect(rows).toContainEqual(['worked days with no online minutes', 3, 'days']);
    } finally {
      untimed.close();
    }
  });

  describe('in a turn', () => {
    const turn = (
      adapter: ScriptedAdapter,
      question = 'Should I go out Saturday?',
    ): TurnOptions => ({
      adapter,
      db,
      system: buildSystemPrompt(),
      history: [],
      question,
      now: A_FRIDAY_AFTERNOON,
    });
    const answer = (change: Partial<AnswerEnvelope> = {}): ScriptedToolCall =>
      answerCall({
        action: 'answer',
        answer:
          'Saturdays pay $22.00 for each hour online without promotions over 4 days, 1st of the 3 days of the week with enough days. Of the times you drive now, morning paid $24.00 an hour on a trip over 12 trips and lunch $20.00 over 6. No time is picked for you yet.',
        sample: { n: 4, unit: 'days', slice: 'Saturdays' },
        missing: null,
        declined: false,
        caveats: [],
        evidence: ['q1'],
        ranked: [],
        ...change,
      });
    /** What a turn sent the model back with, reply by reply. */
    async function rejectionsOf(...changes: Partial<AnswerEnvelope>[]): Promise<string[][]> {
      const adapter = new ScriptedAdapter([
        recommendCall('Saturday'),
        ...changes.map((change) => answer(change)),
        answer(),
      ]);
      const outcome = await runTurn(turn(adapter));
      return outcome.rejections.map((rejection) => [...rejection.problems]);
    }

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
      expect(sentBack).toContain('"line":"morning"');
      expect(sentBack).toContain('"thinRowPositions":[6,7]');
      expect(sentBack).toContain('Today is Friday 2026-04-17.');
      // What `why` shows him: the recommendation as the evidence, by name.
      expect(renderDetails(outcome)).toContain('q1 (14 rows, thin: 6, 7): recommend(2026-04-18)');
    });

    it('takes the sample from any count of the table: the trips on record, the days of a day of the week', async () => {
      expect(
        await rejectionsOf({ sample: { n: 41, unit: 'trips', slice: 'the whole record' } }),
      ).toStrictEqual([]);
    });

    it('refuses an answer that ranks a time left out, and one that prints a figure no row carries', async () => {
      const [ranked, madeUp] = await rejectionsOf(
        { ranked: [{ group: 'dinner', n: 7 }] },
        { answer: 'Saturdays pay $31.50 for each hour online over 4 days.' },
      );

      expect(ranked).toStrictEqual([
        'ranked group "dinner" with n 7 is thin: it may be reported, not ranked',
      ]);
      expect(madeUp?.[0]).toContain('the answer states "$31.50"');
    });

    it('lets no count of the table stand in for money or a share: "$4 more an hour" and "3% more" are his arithmetic, not a row', async () => {
      const [dollars, percent] = await rejectionsOf(
        { answer: 'Morning pays $4 more an hour on a trip than lunch.' },
        { answer: 'Morning pays 3% more than lunch on Saturdays.' },
      );

      expect(dollars?.[0]).toContain('the answer states "$4"');
      expect(percent?.[0]).toContain('the answer states "3%"');
    });

    it('never reads an answer that leans on a left-out time as solid', async () => {
      const adapter = new ScriptedAdapter([
        recommendCall('Saturday'),
        answer({
          answer: 'Dinner paid $28.00 an hour on a trip over 7 trips on Saturdays.',
          sample: { n: 7, unit: 'trips', slice: 'Saturday dinner' },
        }),
      ]);

      const outcome = await runTurn(turn(adapter));

      // Brooklyn's rate is the same $28.00 on this record, so two rows are
      // read as used and one of them is thin.
      expect(outcome.answer).toMatchObject({ trust: 'partly thin', thinShare: { thin: 1, of: 2 } });
    });

    it('reads a day of the week he cannot rate as thin: "1 Monday, too few" is never solid', async () => {
      const said = (declined: boolean): ScriptedToolCall =>
        answer({
          answer: 'Only 1 Monday on your record: too few to rate.',
          sample: { n: 1, unit: 'days', slice: 'Mondays' },
          declined,
        });
      const asked = 'Should I go out Monday?';

      const plain = await runTurn(
        turn(new ScriptedAdapter([recommendCall('Monday'), said(false)]), asked),
      );
      const declined = await runTurn(
        turn(new ScriptedAdapter([recommendCall('Monday'), said(true)]), asked),
      );

      expect(plain.queries[0]?.sql).toBe('recommend(2026-04-20)');
      expect(plain.answer.trust).toBe('partly thin');
      expect(declined.answer.trust).toBe('no call');
    });

    it('sends back a day it cannot read, and counts a recommendation against the queries of the turn', async () => {
      const unreadable = new ScriptedAdapter([
        recommendCall('next week'),
        recommendCall('2026-02-30'),
        recommendCall('Saturday'),
        answer(),
      ]);
      const spent = new ScriptedAdapter([recommendCall('Saturday'), recommendCall('Sunday')]);

      const outcome = await runTurn(turn(unreadable));
      const error: unknown = await runTurn({ ...turn(spent), maxQueries: 1, maxAttempts: 1 }).catch(
        (rejection: unknown) => rejection,
      );

      expect(outcome.rejections.map((rejection) => rejection.problems)).toStrictEqual([
        [
          'day "next week" is not a day: give today, tomorrow, a day of the week, or a date as YYYY-MM-DD',
        ],
        [
          'day "2026-02-30" is not a day: give today, tomorrow, a day of the week, or a date as YYYY-MM-DD',
        ],
      ]);
      expect(error).toBeInstanceOf(TurnError);
      expect((error as TurnError).rejections[0]?.problems).toStrictEqual([
        'query budget of 1 queries per turn is spent; answer now',
      ]);
    });
  });
});
