import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runTurn } from '../../src/agent/chatLoop.js';
import { buildSystemPrompt } from '../../src/agent/prompts.js';
import type { QueryDb } from '../../src/agent/queryDb.js';
import { untimedDaysOf, untimedNoteOf, untimedRefusalOf } from '../../src/agent/untimedDays.js';
import { openRecordDb } from '../recommend/recordFixture.js';
import { answerCall, queryCall, ScriptedAdapter } from './scriptedAdapter.js';

// Days landed with no online minutes (his word of 2026-11-24) keep their
// pay. A model that sums pay over every day and divides by the minutes of
// the days that have them prints a rate nobody earned. The prompt tells it
// to read day_rates; the harness decides: that query is refused, and a
// day_rates result says which days it leaves out.

const POOLED = 'SUM(total_cents) * 60.0 / SUM(online_min)';
const UNTIMED = ['2026-04-06', '2026-04-10', '2026-04-11'];

describe('a query over days with no online minutes', () => {
  it('refuses an aggregate of the minutes over days or weeks that does not leave those days out', () => {
    const refused = (sql: string): boolean => untimedRefusalOf(sql, 3) !== null;

    expect(refused(`SELECT ${POOLED} AS per_hr_online FROM days`)).toBe(true);
    expect(refused(`SELECT ${POOLED} AS per_hr_online FROM weeks`)).toBe(true);
    expect(
      refused(`SELECT day_of_week, COUNT(*) AS n_days, ${POOLED} FROM days GROUP BY day_of_week`),
    ).toBe(true);
    expect(refused('select avg(dead_min) from days d')).toBe(true);
    expect(refused(`SELECT ${POOLED} FROM trips JOIN days ON days.date = earnings_date`)).toBe(
      true,
    );
    expect(untimedRefusalOf(`SELECT ${POOLED} FROM days`, 3)).toBe(
      '3 days have no online minutes (online_min NULL) and still have pay: an aggregate of online_min, active_min or dead_min over days or weeks would set their pay against minutes that never covered it. Read day_rates (it holds only days with online minutes), or add WHERE online_min IS NOT NULL',
    );
  });

  it('lets through what is right: day_rates, the days left out by a filter, a count of them, a rate row by row, and any store with no such day', () => {
    const allowed = (sql: string): boolean => untimedRefusalOf(sql, 3) === null;

    expect(allowed(`SELECT ${POOLED} FROM day_rates`)).toBe(true);
    expect(allowed(`SELECT ${POOLED} FROM days WHERE online_min IS NOT NULL`)).toBe(true);
    expect(allowed(`SELECT ${POOLED} FROM weeks WHERE online_min > 0`)).toBe(true);
    expect(allowed('SELECT COUNT(*) AS n_days FROM days WHERE online_min IS NULL')).toBe(true);
    expect(allowed('SELECT week_start, total_cents * 60.0 / online_min FROM weeks')).toBe(true);
    expect(allowed('SELECT SUM(total_cents) AS total_cents FROM days')).toBe(true);
    expect(untimedRefusalOf(`SELECT ${POOLED} FROM days`, 0)).toBeNull();
  });

  it('says beside a day_rates result how many days it leaves out, and nothing beside any other', () => {
    expect(untimedNoteOf('SELECT COUNT(*) AS n_days FROM day_rates', 3)).toBe(
      '3 days have no online minutes and are not in day_rates: a rate or a total from it rests on the days it counts. For pay or promotions in all, or a count of every worked day, read days.',
    );
    expect(untimedNoteOf('SELECT COUNT(*) AS n FROM trips', 3)).toBeNull();
    expect(untimedNoteOf('SELECT COUNT(*) AS n_days FROM day_rates', 0)).toBeNull();
  });

  describe('in a turn', () => {
    let db: QueryDb;
    beforeAll(() => {
      db = openRecordDb({ withoutMinutes: UNTIMED });
    });
    afterAll(() => {
      db.close();
    });

    it('counts the days with no online minutes in the store', () => {
      expect(untimedDaysOf(db)).toBe(UNTIMED.length);
    });

    it('sends the made-up rate back with the reason, and hands the day_rates result its note', async () => {
      const adapter = new ScriptedAdapter([
        queryCall(`SELECT COUNT(*) AS n_days, ${POOLED} AS per_hr_online FROM days`),
        queryCall(`SELECT COUNT(*) AS n_days, ${POOLED} AS per_hr_online FROM day_rates`),
        answerCall({
          action: 'answer',
          answer: 'Your pay for each hour online rests on 10 days.',
          sample: { n: 10, unit: 'days', slice: 'days with online minutes' },
          missing: null,
          declined: false,
          caveats: [],
          evidence: ['q1'],
          ranked: [],
        }),
      ]);

      const outcome = await runTurn({
        adapter,
        db,
        system: buildSystemPrompt(),
        history: [],
        question: 'What do I make for each hour online?',
      });

      expect(outcome.rejections[0]?.problems[0]).toContain('3 days have no online minutes');
      expect(outcome.queries).toHaveLength(1);
      const [query] = outcome.queries;
      expect(query?.result.ok && query.result.note).toContain('are not in day_rates');
    });
  });
});
