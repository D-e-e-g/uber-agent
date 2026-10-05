import { beforeAll, describe, expect, it } from 'vitest';
import { GOLDEN_DATA_DIR } from '../src/config.js';
import type { Run } from '../src/schemas.js';
import { loadDataStore } from '../src/store/csv.js';
import { deriveZone } from '../src/zones.js';

// Zone derivation (M3 Task 7): the app renders a dropoff as
// "<street>, <locality>, <state>, <country>" and the locality - a Queens
// neighborhood, a borough, or "New York", which names no borough - is the zone the
// driver's "which zones pay" questions group by. Derived at query time from
// the stored address, never stored itself. Anything that is not that exact
// shape is null: unknown is an honest answer, a guess is not.

describe('deriveZone', () => {
  it.each([
    ['110th St, South Richmond Hill, NY, US', 'South Richmond Hill'],
    ['Queens Plz N, Long Island City, NY, US', 'Long Island City'],
    ['Avenue D, Brooklyn, NY, US', 'Brooklyn'],
    ['Lexington Ave, New York, NY, US', 'New York'],
    ['Adams Ave, Franklin Square, NY, US', 'Franklin Square'],
    ['Van Cleef St, Corona, NY, US', 'Corona'],
  ])('reads the locality out of a golden dropoff: %s -> %s', (address, zone) => {
    expect(deriveZone(address)).toBe(zone);
  });

  it("reads a canceled run's pickup address the same way (merchant column)", () => {
    expect(deriveZone('Northern Blvd, Woodside, NY, US')).toBe('Woodside');
  });

  it('returns null for the app\'s "Unknown" dropoff on a canceled run', () => {
    expect(deriveZone('Unknown')).toBeNull();
  });

  it('returns null for a merchant name, which is not an address', () => {
    expect(deriveZone('CVS (100-02 Queens Boulevard)')).toBeNull();
    expect(deriveZone("DICK'S Sporting Goods (73-25 Woodhaven Boulevard)")).toBeNull();
    expect(deriveZone('Yunnan Rice Noodle House 云楠米线')).toBeNull();
  });

  it('returns null for a comma-laden merchant name that happens to have four parts', () => {
    expect(deriveZone('Bagels, Coffee, & More, Inc (30-11 Steinway St)')).toBeNull();
  });

  it('reads a dropoff over the state line: the region codes must be codes, not NY', () => {
    expect(deriveZone('Washington St, Hoboken, NJ, US')).toBe('Hoboken');
  });

  it('returns null rather than guess when the shape has fewer or more than four parts', () => {
    expect(deriveZone('Brooklyn, NY, US')).toBeNull();
    expect(deriveZone('Astoria')).toBeNull();
    expect(deriveZone('Apt 2, 27th St, Astoria, NY, US')).toBeNull();
  });

  it('returns null when any part is empty', () => {
    expect(deriveZone('27th St, , NY, US')).toBeNull();
    expect(deriveZone(', Astoria, NY, US')).toBeNull();
    expect(deriveZone('')).toBeNull();
  });

  it("trims stray whitespace around the parts but keeps the locality's own spacing", () => {
    expect(deriveZone('  27th St ,  South Richmond Hill , NY , US  ')).toBe('South Richmond Hill');
  });
});

describe('deriveZone over golden/runs.csv', () => {
  let runs: readonly Run[];

  beforeAll(async () => {
    runs = (await loadDataStore(GOLDEN_DATA_DIR)).runs;
  });

  it('derives a zone for every dropoff except the canceled runs\' "Unknown"', () => {
    const unknown = runs.filter((run) => run.dropoffArea === 'Unknown');
    const known = runs.filter((run) => run.dropoffArea !== 'Unknown');

    expect(unknown).toHaveLength(10);
    expect(unknown.map((run) => deriveZone(run.dropoffArea))).toStrictEqual(
      unknown.map(() => null),
    );
    expect(known.filter((run) => deriveZone(run.dropoffArea) === null)).toStrictEqual([]);
  });

  it('groups the golden week into these 24 dropoff zones', () => {
    const zones = new Set(runs.flatMap((run) => deriveZone(run.dropoffArea) ?? []));

    expect([...zones].sort()).toStrictEqual([
      'Arverne',
      'Astoria',
      'Brooklyn',
      'Cambria Heights',
      'College Point',
      'Corona',
      'East Elmhurst',
      'Elmhurst',
      'Flushing',
      'Forest Hills',
      'Franklin Square',
      'Fresh Meadows',
      'Glendale',
      'Howard Beach',
      'Kew Gardens',
      'Long Island City',
      'Maspeth',
      'New York',
      'Rego Park',
      'Saint Albans',
      'South Richmond Hill',
      'Springfield Gardens',
      'Whitestone',
      'Woodside',
    ]);
  });
});
