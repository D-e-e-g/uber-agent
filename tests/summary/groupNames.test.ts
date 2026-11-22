import { describe, expect, it } from 'vitest';
import { namesSaidIn, withoutNames } from '../../src/summary/groupNames.js';

// Which groups a text names (his plan of 2026-11-22: a wrong neighborhood
// is a wrong fact, so a figure must be said of its own group by name).

const NAMES = ['Courier', 'Courier Saver', 'EATS Delivery', 'morning', 'late', 'Forest Hills'];

describe('namesSaidIn: the group names a text says', () => {
  it('unit: finds a name whatever its case, and with a plural s', () => {
    expect(namesSaidIn('Mornings paid best, then courier trips.', NAMES)).toStrictEqual([
      'Courier',
      'morning',
    ]);
  });

  it('unit: a longer name is not also the shorter one inside it', () => {
    expect(namesSaidIn('Courier Saver leads your record.', NAMES)).toStrictEqual(['Courier Saver']);
    expect(namesSaidIn('Courier Saver leads, Courier is next.', NAMES)).toStrictEqual([
      'Courier',
      'Courier Saver',
    ]);
  });

  it('unit: a name with brackets in it is read as written, and a possessive is the name', () => {
    expect(
      namesSaidIn("Astoria's week beat NYC (borough unknown).", [
        'Astoria',
        'NYC (borough unknown)',
        'NYC',
      ]),
    ).toStrictEqual(['Astoria', 'NYC (borough unknown)']);
  });

  it('unit: withoutNames takes every name out of the text, so a count meets its unit', () => {
    expect(withoutNames('only two Courier Saver trips and 3 late trips', NAMES)).toBe(
      'only two   trips and 3   trips',
    );
  });

  it('unit: a name inside a longer word, or half a name, is not the name', () => {
    expect(namesSaidIn('Later that week EATS was slow in the Forest.', NAMES)).toStrictEqual([]);
  });
});
