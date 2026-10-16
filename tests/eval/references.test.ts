import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadGoldenSource } from '../agent/goldenSource.js';
import { buildDataset } from '../../src/agent/dataset.js';
import { openQueryDb, type QueryDb } from '../../src/agent/queryDb.js';
import { CAPABILITY_QUESTIONS } from '../../src/eval/capability.js';
import { GOLDEN_WEB_REFERENCES, referenceOf, type PinnedValue } from '../../src/eval/references.js';
import { TRUST_WORDS } from '../../src/agent/protocol.js';

// The reference pins (M5 Task 15): every pinned value is read back from
// the golden-web database by its own SQL, so a pin cannot drift from the
// data it claims to describe. Money and rates are compared at two
// decimals (the precision the pins are written to), counts exactly.

const DECIMALS = 2;

let db: QueryDb;

beforeAll(async () => {
  db = openQueryDb(buildDataset([await loadGoldenSource()]));
});

afterAll(() => {
  db.close();
});

/** The one cell a pinned value's SQL reads. */
function cellOf(pinned: PinnedValue): number {
  const result = db.runQuery(pinned.sql);
  if (!result.ok) throw new Error(`pin SQL failed (${result.kind}): ${result.message}`);
  expect(result.rows).toHaveLength(1);
  const value = result.rows[0]?.[pinned.column];
  if (typeof value !== 'number') {
    throw new Error(`pin column ${pinned.column} is not a number: ${String(value)}`);
  }
  return value;
}

describe('GOLDEN_WEB_REFERENCES: the pins verified against the golden-web db', () => {
  it('has one entry per capability question, in question order', () => {
    // Assert
    expect(GOLDEN_WEB_REFERENCES.map((reference) => reference.number)).toEqual(
      CAPABILITY_QUESTIONS.map((question) => question.number),
    );
  });

  it('every pinned trust word is one of the four, and the trick question pins not-in-data alone', () => {
    // Assert
    for (const reference of GOLDEN_WEB_REFERENCES) {
      expect(reference.trust.length).toBeGreaterThan(0);
      for (const word of reference.trust) expect(TRUST_WORDS).toContain(word);
    }
    expect(referenceOf(11)?.trust).toEqual(['not-in-data']);
    expect(referenceOf(11)?.facts).toEqual([]);
  });

  it('where a question pins its structural trust, the golden-week words are within it', () => {
    // Assert
    for (const question of CAPABILITY_QUESTIONS) {
      if (question.expectedTrust === undefined) continue;
      for (const word of referenceOf(question.number)?.trust ?? []) {
        expect(question.expectedTrust).toContain(word);
      }
    }
  });

  it('the change-to-try question pins no number and never solid', () => {
    // Assert
    expect(referenceOf(10)?.facts).toEqual([]);
    expect(referenceOf(10)?.trust).not.toContain('solid');
  });

  describe.each(GOLDEN_WEB_REFERENCES.flatMap((reference) => reference.facts))(
    'fact: $label',
    (fact) => {
      it.each(fact.anyOf)('$column from its SQL equals the pinned $value', (pinned) => {
        // Act
        const cell = cellOf(pinned);

        // Assert
        if (Number.isInteger(pinned.value)) expect(cell).toBe(pinned.value);
        else expect(cell).toBeCloseTo(pinned.value, DECIMALS);
      });
    },
  );

  it('every label states its pinned values as the driver reads them: cents as dollars, a share as a percent, a count as is', () => {
    // Arrange
    const asPrinted = (pinned: PinnedValue): string => {
      if (pinned.column.endsWith('share'))
        return `${(pinned.value * 100).toFixed(1).replace(/\.0$/, '')}%`;
      if (pinned.column.includes('cents')) return `$${(pinned.value / 100).toFixed(2)}`;
      return String(pinned.value);
    };

    // Assert
    for (const fact of GOLDEN_WEB_REFERENCES.flatMap((reference) => reference.facts)) {
      for (const pinned of fact.anyOf) expect(fact.label).toContain(asPrinted(pinned));
    }
  });
});
