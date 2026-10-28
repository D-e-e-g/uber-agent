import { describe, expect, it } from 'vitest';
import { glossaryTextOf, MEANING_ENTRIES } from '../../src/agent/meaning.js';
import {
  NOT_CAPTURED,
  NOT_CAPTURED_IDS,
  notCapturedOf,
  notCapturedTextOf,
} from '../../src/agent/notCaptured.js';
import { buildSystemPrompt } from '../../src/agent/prompts.js';
import { ANSWER_TOOL, TOOL_CONTRACT } from '../../src/agent/protocol.js';

// One named list of the measurements the app never gave us (his order of
// 2026-10-27, part 3 (c)): the prompt's not-captured paragraph, the
// glossary's not-in-data entry and the answer tool's `missing` field all
// come from it, so the model and the grader read one list and no regex
// guesses at wording.

describe('the not-captured list', () => {
  it('unit: every id is unique, short and written in the one shape the model types', () => {
    // Assert
    expect(new Set(NOT_CAPTURED_IDS).size).toBe(NOT_CAPTURED.length);
    for (const id of NOT_CAPTURED_IDS) expect(id).toMatch(/^[a-z][a-z0-9-]*$/);
  });

  it('unit: the six measurements of the prompt line are on it, each with his words', () => {
    // Assert
    expect(NOT_CAPTURED_IDS).toEqual([
      'online-time-per-slice',
      'surge-split',
      'routes',
      'declined-offers',
      'sessions',
      'repositioning',
    ]);
    for (const measurement of NOT_CAPTURED) {
      expect(measurement.name).not.toBe('');
      expect(measurement.words.length).toBeGreaterThan(0);
    }
  });

  it('unit: notCapturedOf reads one measurement by id', () => {
    // Assert
    expect(notCapturedOf('sessions').name).toMatch(/session/i);
  });

  it('unit: the prompt paragraph names every measurement by its id and name, and the stand-ins as stand-ins', () => {
    // Act
    const text = notCapturedTextOf(NOT_CAPTURED);

    // Assert
    for (const measurement of NOT_CAPTURED) {
      expect(text).toContain(measurement.id);
      expect(text).toContain(measurement.name);
      if (measurement.proxy !== null) expect(text).toContain(measurement.proxy);
    }
    expect(text).toContain('- surge-split: the surge or base split of a payout. Not stored: ');
    expect(text).toMatch(/surge-split: [^\n]*Proxy: none\./);
  });

  it('integration: the tool contract the model reads lists every id, rendered, never a template placeholder', () => {
    // Assert
    expect(TOOL_CONTRACT).not.toContain('${');
    for (const id of NOT_CAPTURED_IDS) expect(TOOL_CONTRACT).toContain(id);
  });

  it('integration: the system prompt and the glossary carry the list, so the model reads it twice from one source', () => {
    // Act
    const prompt = buildSystemPrompt();
    const glossary = glossaryTextOf(MEANING_ENTRIES);

    // Assert
    for (const measurement of NOT_CAPTURED) {
      expect(prompt).toContain(measurement.name);
      expect(glossary).toContain(measurement.id);
      for (const word of measurement.words) expect(glossary).toContain(word);
    }
  });

  it("integration: the answer tool's missing field is the list's ids or null, so an id off the list never reaches the harness", () => {
    // Arrange
    const properties = ANSWER_TOOL.inputSchema['properties'] as Record<string, unknown>;
    const missing = JSON.stringify(properties['missing']);

    // Assert
    for (const id of NOT_CAPTURED_IDS) expect(missing).toContain(`"${id}"`);
    expect(missing).toContain('null');
  });
});
