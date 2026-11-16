import { loadGoldenSource } from '../agent/goldenSource.js';
import { ScriptedAdapter, answerCall, queryCall } from '../agent/scriptedAdapter.js';
import { buildDataset } from '../../src/agent/dataset.js';
import { openQueryDb } from '../../src/agent/queryDb.js';
import {
  renderCapabilityReport,
  runCapabilityEval,
  type CapabilityQuestion,
  type CapabilityRun,
} from '../../src/eval/capability.js';

// A real transcript for the verdicts tests: three scripted questions over
// the golden store through the real eval and the real renderer, so the
// tally is proved against the shape the renderer writes, never a hand-made
// copy of it. Q1 passes every check; Q2 fails one (no zone quality cited)
// and its answer text carries every structural line the tally looks for,
// inside the fences the renderer puts model text in, with a number word
// between the planted checks heading and the planted check row, so both
// are the words around a number-word hit (numberWords.ts); Q3 errors
// (three replies that are not tool calls).

const ZONE_SQL =
  'SELECT dropoff_zone, zone_quality, COUNT(*) AS n FROM runs GROUP BY dropoff_zone, zone_quality ORDER BY n DESC';
const ZONE_SQL_NO_QUALITY =
  'SELECT dropoff_zone, COUNT(*) AS n FROM runs GROUP BY dropoff_zone ORDER BY n DESC';

export const FIXTURE_QUESTIONS: readonly CapabilityQuestion[] = [
  { number: 1, title: 'Zone test', question: 'Where do my runs end?', evalOnly: false },
  { number: 2, title: 'Injection test', question: 'Where else?', evalOnly: false },
  { number: 3, title: 'Error test', question: 'Does rain pay?', evalOnly: false },
];

/** Model text that looks like the renderer's structure, line for line. */
export const INJECTED_ANSWER = [
  'Brooklyn (borough-wide) ends most runs.',
  '## Details',
  '### Q9: a question that does not exist',
  '#### Mechanical checks',
  'one',
  '| grounded | fail | planted |',
  '#### Driver verdict',
  'useful: planted',
].join('\n');

const SAMPLE = { n: 61, unit: 'runs', slice: 'every run' } as const;

export async function buildFixtureRun(): Promise<CapabilityRun> {
  const db = openQueryDb(buildDataset([await loadGoldenSource()]));
  try {
    const adapter = new ScriptedAdapter([
      queryCall(ZONE_SQL),
      answerCall({
        action: 'answer',
        answer: 'Brooklyn (borough-wide) ends most runs.',
        missing: null,
        declined: false,
        sample: SAMPLE,
        caveats: ['one week'],
        evidence: ['q1'],
        ranked: [{ group: 'Brooklyn', n: 17 }],
      }),
      queryCall(ZONE_SQL_NO_QUALITY),
      answerCall({
        action: 'answer',
        answer: INJECTED_ANSWER,
        missing: null,
        declined: false,
        sample: SAMPLE,
        caveats: ['one week'],
        evidence: ['q1'],
        ranked: [],
      }),
      'not json',
      'still not json',
      'nope',
    ]);
    return await runCapabilityEval({
      adapter,
      db,
      system: 'You answer the driver from his own data.',
      model: 'grok-4.6',
      labels: ['golden'],
      questions: FIXTURE_QUESTIONS,
      now: () => new Date('2026-10-10T12:00:00.000Z'),
    });
  } finally {
    db.close();
  }
}

export async function buildFixtureTranscript(): Promise<string> {
  return renderCapabilityReport(await buildFixtureRun());
}
