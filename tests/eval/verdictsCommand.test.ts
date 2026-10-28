import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { tallyVerdictsCommand } from '../../src/eval/verdictsCommand.js';
import { buildFixtureTranscript } from './transcriptFixture.js';

// The real command path over temp files: his verdicts land in the
// rendered transcript, the report says how often the checks agreed, and a
// refused file leaves the transcript untouched.

let TRANSCRIPT: string;

beforeAll(async () => {
  TRANSCRIPT = await buildFixtureTranscript();
});

async function tempFiles(
  verdicts: string,
): Promise<{ transcriptPath: string; verdictsPath: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), 'verdicts-'));
  const transcriptPath = path.join(dir, 'run.md');
  const verdictsPath = path.join(dir, 'run.verdicts.json');
  await writeFile(transcriptPath, TRANSCRIPT, 'utf8');
  await writeFile(verdictsPath, verdicts, 'utf8');
  return { transcriptPath, verdictsPath };
}

describe('tallyVerdictsCommand', () => {
  it('cli-e2e: writes his verdict into the transcript and reports the agreement', async () => {
    // Arrange
    const files = await tempFiles(
      JSON.stringify({ verdicts: [{ question: 2, verdict: 'wrong', note: 'not what I see' }] }),
    );

    // Act
    const result = await tallyVerdictsCommand(files);

    // Assert
    expect(result.report).toBe(
      [
        'Driver verdict: 0 of 1 judged questions useful or correctly declining; checks agreed with his verdict on 1 of 1',
        'Q2: wrong; checks fail; agreed',
        `Written: ${files.transcriptPath}`,
      ].join('\n'),
    );
    const written = await readFile(files.transcriptPath, 'utf8');
    expect(written).toContain('#### Driver verdict\n\nwrong: not what I see\n### Q3: ');
  });

  it('cli-e2e: a refused verdicts file names the file and leaves the transcript untouched', async () => {
    // Arrange
    const files = await tempFiles(
      JSON.stringify({ verdicts: [{ question: 7, verdict: 'useful', note: '' }] }),
    );

    // Act / Assert
    await expect(tallyVerdictsCommand(files)).rejects.toThrow(
      /run\.verdicts\.json: .*Q7 not in the transcript/,
    );
    expect(await readFile(files.transcriptPath, 'utf8')).toBe(TRANSCRIPT);
  });
});
