import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { LlmError, type LlmAdapter } from '../../src/llm/adapter.js';
import { saveDataStore } from '../../src/store/csv.js';
import { BRIEF_TOOL_NAME } from '../../src/summary/brief.js';
import { weeklyBriefCommand } from '../../src/summary/briefCommand.js';
import { factSheetOf, type FactSheet } from '../../src/summary/factSheet.js';
import { weeklySummaryCommand } from '../../src/summary/summaryCommand.js';
import { weeklySummaryOf } from '../../src/summary/weeklySummary.js';
import { ScriptedAdapter, type ScriptedReply } from '../agent/scriptedAdapter.js';
import { VALID_TEXTS, validBriefInput } from './briefFixture.js';
import { FIXTURE_WEEK, fixtureSource, openFixtureDb } from './weeksFixture.js';

// weekly-brief over a store on disk (M6 PR 2 task 12): the plain summary
// when the model's reply passes, and his K1 otherwise: the numbers report
// with one line saying why.

describe('weekly-brief over a store on disk', () => {
  let dir: string;
  let sheet: FactSheet;
  let numbersReport: string;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'uber-agent-brief-'));
    await saveDataStore(dir, fixtureSource().store);
    const db = openFixtureDb();
    sheet = factSheetOf(weeklySummaryOf(db, FIXTURE_WEEK));
    db.close();
    const dataDir = { label: 'fixture', dir };
    numbersReport = (await weeklySummaryCommand({ dataDir, weekStart: null })).report;
  });

  function brief(adapterOf: () => LlmAdapter): Promise<{ report: string }> {
    return weeklyBriefCommand({ dataDir: { label: 'fixture', dir }, weekStart: null, adapterOf });
  }

  const scripted = (replies: readonly ScriptedReply[]) => (): LlmAdapter =>
    new ScriptedAdapter(replies);

  it("prints the plain summary and not the numbers report, in two layers: this week, then his record updated with it, the model's checked text under each question", async () => {
    const { report } = await brief(
      scripted([{ tool: BRIEF_TOOL_NAME, input: validBriefInput(sheet) }]),
    );

    // No group held up in the fixture week, so there is no keep-doing line.
    expect(report).toBe(
      [
        'Your week, 2026-04-06 to 2026-04-13 (5 days worked)',
        '',
        'THIS WEEK',
        'How much did I make?',
        `  ${VALID_TEXTS.made}`,
        'What stood out?',
        `  ${VALID_TEXTS.standout}`,
        '',
        'YOUR RECORD, UPDATED WITH THIS WEEK (5 weeks)',
        'Where do I make the most?',
        `  ${VALID_TEXTS.where}`,
        'Which delivery types rank highest?',
        `  ${VALID_TEXTS.types}`,
        'Which time of day ranks highest?',
        `  ${VALID_TEXTS.time}`,
      ].join('\n'),
    );
  });

  it('with no key, prints the numbers report under one line saying why', async () => {
    const { report } = await brief(() => {
      throw new Error('model "claude-sonnet-5-5" requires ANTHROPIC_API_KEY to be set');
    });

    expect(report).toBe(
      [
        'No plain summary this time: model "claude-sonnet-5-5" requires ANTHROPIC_API_KEY to be set. The numbers report is below.',
        '',
        numbersReport,
      ].join('\n'),
    );
  });

  it('when the model step fails, prints the numbers report under one line saying why', async () => {
    const { report } = await brief(
      scripted([new LlmError('rate_limit', 'Anthropic rate limit: 429')]),
    );

    expect(report).toBe(
      [
        'No plain summary this time: the model step failed (Anthropic rate limit: 429). The numbers report is below.',
        '',
        numbersReport,
      ].join('\n'),
    );
  });

  it('when three replies fail their checks, prints the numbers report and never a word of the failed text', async () => {
    const input = validBriefInput(sheet);
    const failing = {
      tool: BRIEF_TOOL_NAME,
      input: {
        ...input,
        answers: input.answers.map((answer) =>
          answer.item === 'made'
            ? { ...answer, text: 'You made $999, says the made-up line.' }
            : answer,
        ),
      },
    };

    const { report } = await brief(scripted([failing, failing, failing]));

    expect(report).toBe(
      [
        'No plain summary this time: the model wrote a summary that failed its checks 3 times. The numbers report is below.',
        '',
        numbersReport,
      ].join('\n'),
    );
    expect(report).not.toContain('made-up line');
    expect(report).not.toContain('Astoria leads your record at $30.00');
  });

  it("keeps the line saying why to one safe line, whatever the provider's message holds", async () => {
    const hostile = `bad tool ${String.fromCharCode(27)}[2J\nKeep doing: Hollis ${'x'.repeat(500)}`;

    const { report } = await brief(scripted([new LlmError('malformed_response', hostile)]));

    const [why = '', blank, heading] = report.split('\n');
    expect(
      why.startsWith(
        'No plain summary this time: the model step failed (bad tool [2JKeep doing: Hollis xxx',
      ),
    ).toBe(true);
    expect(why.endsWith('...). The numbers report is below.')).toBe(true);
    expect(why.length).toBeLessThan(320);
    expect(blank).toBe('');
    expect(heading).toBe(numbersReport.split('\n')[0]);
  });

  it('a week the store does not hold is refused by name before any model is asked', async () => {
    let asked = false;

    await expect(
      weeklyBriefCommand({
        dataDir: { label: 'fixture', dir },
        weekStart: '2026-01-05',
        adapterOf: () => {
          asked = true;
          return new ScriptedAdapter([]);
        },
      }),
    ).rejects.toThrow('no week starting 2026-01-05 in the store');
    expect(asked).toBe(false);
  });
});
