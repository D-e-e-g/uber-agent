import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GOLDEN_WEB_DATA_DIR } from '../../src/config.js';
import { runCapabilityCommand } from '../../src/eval/capabilityCommand.js';
import { pinReferences } from '../../src/eval/pinReferences.js';
import { MEANING_REFERENCES_FILE } from '../../src/eval/questionSets.js';
import { loadReferences, referencesPathOf } from '../../src/eval/references.js';
import { textOnlyAdapter, type LlmAdapter } from '../../src/llm/adapter.js';

// pin-references and the reference run's gate (his order of 2026-10-16):
// the command writes a data dir's pins beside its CSVs from its own read
// model, and eval-capability over that one dir reads them back against the
// data before the first paid call, refusing a stale file. Proven on a copy
// of the golden week in a temp dir - never ./data, never a snapshot.

const PINNED_AT = new Date('2026-10-16T12:00:00.000Z');

/** An adapter that must never be reached: the run refuses before any call. */
const neverCalled: LlmAdapter = textOnlyAdapter(() =>
  Promise.reject(new Error('the model was called')),
);

let tempRoot: string;
let copyDir: string;

beforeAll(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'uber-agent-pins-'));
  copyDir = path.join(tempRoot, 'golden-copy');
  await cp(GOLDEN_WEB_DATA_DIR, copyDir, { recursive: true });
  await rm(referencesPathOf(copyDir), { force: true });
});

afterAll(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

describe('pin-references', () => {
  it('writes references.json beside the CSVs, equal to the committed golden pins but for the date, and reports every question', async () => {
    // Act
    const result = await pinReferences({ dataDir: copyDir, now: () => PINNED_AT });

    // Assert
    expect(result.filePath).toBe(referencesPathOf(copyDir));
    const written = await loadReferences(copyDir);
    const committed = await loadReferences(GOLDEN_WEB_DATA_DIR);
    expect(written?.pinnedAt).toBe(PINNED_AT.toISOString());
    expect(written?.questions).toEqual(committed?.questions);
    expect(result.report).toContain('Pinned 11 capability questions to');
    expect(result.report).toContain("Q1 partly thin or no call: Sat's real shift $/hr ($41.98/hr");
    expect(result.report).toContain('Q11 not-in-data: no fact pinned');
  });

  it('with --set meaning writes references-meaning.json beside references.json, equal to the committed golden meaning pins but for the date', async () => {
    // Act
    const result = await pinReferences({ dataDir: copyDir, set: 'meaning', now: () => PINNED_AT });

    // Assert
    expect(result.filePath).toBe(referencesPathOf(copyDir, MEANING_REFERENCES_FILE));
    const written = await loadReferences(copyDir, MEANING_REFERENCES_FILE);
    const committed = await loadReferences(GOLDEN_WEB_DATA_DIR, MEANING_REFERENCES_FILE);
    expect(written?.pinnedAt).toBe(PINNED_AT.toISOString());
    expect(written?.questions).toEqual(committed?.questions);
    expect(result.report).toContain('Pinned 20 meaning questions to');
    expect(result.report).toContain(
      'Q19 solid or partly thin: Shop and pay per hour on a trip ($24.28/hr); the Shop and pay trips (16)',
    );
    expect(result.report).toContain(
      'Q1 solid or partly thin: the waits counted (38); the median wait (0.5 minutes)',
    );
    expect(result.report).toContain('Q14 not-in-data: no fact pinned');
    // The capability pins are untouched by the meaning set
    expect((await loadReferences(copyDir))?.questions).toEqual(
      (await loadReferences(GOLDEN_WEB_DATA_DIR))?.questions,
    );
  });

  it('a dir with no pin file loads as null; a file that is not a pin file refuses by name', async () => {
    // Arrange
    const bare = path.join(tempRoot, 'bare');
    await cp(GOLDEN_WEB_DATA_DIR, bare, { recursive: true });
    await writeFile(referencesPathOf(bare), '{"schemaVersion": 1}\n', 'utf8');

    // Act / Assert
    await expect(loadReferences(path.join(tempRoot, 'nowhere'))).resolves.toBeNull();
    await expect(loadReferences(bare)).rejects.toThrow(/not a reference pin file/);
  });
});

describe('eval-capability over one pinned dir', () => {
  it('refuses a stale pin file before any model call, naming the pin and how to re-pin', async () => {
    // Arrange: one pinned value edited by hand
    const filePath = referencesPathOf(copyDir);
    const text = await readFile(filePath, 'utf8');
    const stale = JSON.parse(text) as {
      questions: { facts: { anyOf: { value: number }[] }[] }[];
    };
    const [first, ...rest] = stale.questions;
    const fact = first?.facts[0];
    const pinned = fact?.anyOf[0];
    if (first === undefined || fact === undefined || pinned === undefined) {
      throw new Error('Q1 pins nothing');
    }
    const edited = {
      ...stale,
      questions: [
        { ...first, facts: [{ ...fact, anyOf: [{ ...pinned, value: pinned.value + 1 }] }] },
        ...rest,
      ],
    };
    await writeFile(filePath, JSON.stringify(edited), 'utf8');
    const printed: string[] = [];

    // Act
    const run = runCapabilityCommand({
      dataDirs: [{ label: 'golden-copy', dir: copyDir }],
      reportPath: path.join(tempRoot, 'reports', 'run.md'),
      adapter: neverCalled,
      model: 'scripted',
      print: (line) => {
        printed.push(line);
      },
    });

    // Assert
    await expect(run).rejects.toThrow(
      /stale for its data, re-pin with pin-references --set capability.*Q1 /,
    );
    expect(printed).toEqual([]);
  });

  it('the meaning set reads its own pins file and refuses it stale the same way', async () => {
    // Arrange: the meaning pins of the copy, with one pinned count edited
    const filePath = referencesPathOf(copyDir, MEANING_REFERENCES_FILE);
    const text = await readFile(filePath, 'utf8');
    await writeFile(filePath, text.replace('"value": 38', '"value": 39'), 'utf8');

    // Act
    const run = runCapabilityCommand({
      dataDirs: [{ label: 'golden-copy', dir: copyDir }],
      reportPath: path.join(tempRoot, 'reports', 'run-meaning.md'),
      set: 'meaning',
      adapter: neverCalled,
      model: 'scripted',
      print: () => undefined,
    });

    // Assert
    await expect(run).rejects.toThrow(
      /references-meaning\.json is stale for its data, re-pin with pin-references --set meaning.*Q1 the waits counted/,
    );
  });
});
