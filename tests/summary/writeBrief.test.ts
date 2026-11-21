import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { QueryDb } from '../../src/agent/queryDb.js';
import { LlmError } from '../../src/llm/adapter.js';
import { BRIEF_TOOL_NAME } from '../../src/summary/brief.js';
import { factSheetOf, sheetTextOf, type FactSheet } from '../../src/summary/factSheet.js';
import { weeklySummaryOf } from '../../src/summary/weeklySummary.js';
import { writeBrief } from '../../src/summary/writeBrief.js';
import { ScriptedAdapter, type ScriptedToolCall } from '../agent/scriptedAdapter.js';
import { factIdOf, PAY_GAP, validBriefInput } from './briefFixture.js';
import { FIXTURE_WEEK, openFixtureDb } from './weeksFixture.js';

// The writing loop (M6 PR 2 task 11): one model call with one tool and no
// query, a reply that fails a check sent back with every reason, at most 3
// tries, and a named failure instead of a thrown one, so the caller can
// fall back to the numbers report (his K1).

describe('the writing loop (unit: the loop)', () => {
  let db: QueryDb;
  let sheet: FactSheet;
  beforeAll(() => {
    db = openFixtureDb();
    sheet = factSheetOf(weeklySummaryOf(db, FIXTURE_WEEK));
  });
  afterAll(() => {
    db.close();
  });

  const good = (): ScriptedToolCall => ({ tool: BRIEF_TOOL_NAME, input: validBriefInput(sheet) });

  /** A reply with a made-up figure and a gap declared the wrong way. */
  function bad(): ScriptedToolCall {
    const input = validBriefInput(sheet);
    const gap = factIdOf(sheet, PAY_GAP);
    return {
      tool: BRIEF_TOOL_NAME,
      input: {
        ...input,
        answers: input.answers.map((answer) => {
          if (answer.item === 'made') return { ...answer, text: 'You made $999 this week.' };
          if (answer.item === 'trending') {
            return { ...answer, directions: [{ fact: gap, direction: 'up' }] };
          }
          return answer;
        }),
      },
    };
  }

  it('accepts a reply that passes on the first try, having handed the model the sheet and one tool that runs no query', async () => {
    const adapter = new ScriptedAdapter([good()]);

    const outcome = await writeBrief({ adapter, sheet });

    if (outcome.kind !== 'written') throw new Error(outcome.reason);
    expect(outcome.brief.answers).toHaveLength(6);
    expect(outcome.rejections).toStrictEqual([]);
    expect(adapter.calls).toHaveLength(1);
    const [call] = adapter.calls;
    expect(call?.request?.tools.map((tool) => tool.name)).toStrictEqual([BRIEF_TOOL_NAME]);
    expect(call?.messages).toStrictEqual([{ role: 'user', text: sheetTextOf(sheet) }]);
  });

  it('sends a failing reply back with every reason, and accepts the next one', async () => {
    const adapter = new ScriptedAdapter([bad(), good()]);
    const gap = factIdOf(sheet, PAY_GAP);

    const outcome = await writeBrief({ adapter, sheet });

    if (outcome.kind !== 'written') throw new Error(outcome.reason);
    expect(outcome.rejections).toStrictEqual([
      [
        '"made" prints $999, which is not the value of a fact it cites: cite the fact it comes from, or leave the number out',
        `"trending" declares ${gap} as up, the sheet says down`,
      ],
    ]);
    const feedback = adapter.calls[1]?.messages.at(-1);
    expect(feedback?.toolResult?.isError).toBe(true);
    expect(feedback?.toolResult?.content).toContain('- "made" prints $999');
    expect(feedback?.toolResult?.content).toContain(`- "trending" declares ${gap} as up`);
  });

  it('sends back a reply that calls no tool, or a tool that is not write_summary', async () => {
    const adapter = new ScriptedAdapter([
      'Here is your week.',
      { tool: 'query', input: { sql: 'SELECT 1' } },
      good(),
    ]);

    const outcome = await writeBrief({ adapter, sheet });

    if (outcome.kind !== 'written') throw new Error(outcome.reason);
    expect(outcome.rejections).toStrictEqual([
      ['the reply made no tool call: reply with one write_summary call'],
      ['the reply called "query": the only tool is write_summary'],
    ]);
  });

  it('gives up after three failing replies with a named failure that keeps the reasons', async () => {
    const adapter = new ScriptedAdapter([bad(), bad(), bad()]);

    const outcome = await writeBrief({ adapter, sheet });

    expect(outcome.kind).toBe('failed');
    if (outcome.kind !== 'failed') return;
    expect(outcome.reason).toBe('the model wrote a summary that failed its checks 3 times');
    expect(outcome.rejections).toHaveLength(3);
    expect(adapter.calls).toHaveLength(3);
  });

  it('turns a provider error into a named failure, never a thrown one', async () => {
    const adapter = new ScriptedAdapter([
      new LlmError('auth', 'Anthropic authentication failed: 401 invalid x-api-key'),
    ]);

    const outcome = await writeBrief({ adapter, sheet });

    expect(outcome).toMatchObject({
      kind: 'failed',
      reason: 'the model step failed (Anthropic authentication failed: 401 invalid x-api-key)',
    });
  });

  it("lets a failure that is not the provider's through: a bug is not a reason to fall back", async () => {
    const adapter = new ScriptedAdapter([]);

    await expect(writeBrief({ adapter, sheet })).rejects.toThrow(
      'scripted adapter ran out of replies',
    );
  });
});
