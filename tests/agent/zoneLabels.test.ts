import { beforeAll, describe, expect, it } from 'vitest';
import {
  countUnreadableDropoffs,
  KNOWN_NEIGHBORHOODS,
  unverifiedZonesOf,
  zoneLabelOf,
  type ZoneQuality,
} from '../../src/agent/zoneLabels.js';
import { GOLDEN_DATA_DIR } from '../../src/config.js';
import type { Run } from '../../src/schemas.js';
import { loadDataStore } from '../../src/store/csv.js';

// Honest zone labels (M4 Task 3): a derived zone is only as fine as the
// locality the app printed. A Queens dropoff names its neighborhood; a
// Brooklyn dropoff names the whole borough; "New York" names no borough at
// all. The label carries that difference so no answer can rank a borough
// against a neighborhood as if they were the same kind of place.

describe('zoneLabelOf', () => {
  it.each([
    ['110th St, South Richmond Hill, NY, US', 'South Richmond Hill'],
    ['Queens Plz N, Long Island City, NY, US', 'Long Island City'],
    ['Adams Ave, Franklin Square, NY, US', 'Franklin Square'],
  ])('labels a named neighborhood as a neighborhood: %s', (address, zone) => {
    expect(zoneLabelOf(address)).toStrictEqual({ zone, quality: 'neighborhood' });
  });

  it.each([
    'Avenue D, Brooklyn, NY, US',
    '9th St, Brooklyn, NY, US',
    'Fulton St, Brooklyn, NY, US',
  ])('labels a Brooklyn dropoff as borough-wide: %s', (address) => {
    expect(zoneLabelOf(address)).toStrictEqual({ zone: 'Brooklyn', quality: 'borough-wide' });
  });

  it('labels "New York" as ambiguous and never prints it as a bare locality', () => {
    expect(zoneLabelOf('Lexington Ave, New York, NY, US')).toStrictEqual({
      zone: 'NYC (borough unknown)',
      quality: 'ambiguous',
    });
  });

  it('has no zone for the app\'s "Unknown" dropoff', () => {
    expect(zoneLabelOf('Unknown')).toStrictEqual({ zone: null, quality: 'none' });
  });

  // Neither has appeared in the stored weeks yet; the postal service
  // addresses both boroughs by borough name, as it does Brooklyn.
  it.each([
    ['Grand Concourse, Bronx, NY, US', 'Bronx'],
    ['Hylan Blvd, Staten Island, NY, US', 'Staten Island'],
  ])('labels a not-yet-seen borough-name locality as borough-wide: %s', (address, zone) => {
    expect(zoneLabelOf(address)).toStrictEqual({ zone, quality: 'borough-wide' });
  });

  // The app prints the same place under more than one name (the five
  // aliases seen in his weeks, diagnosis step 6): each reads as the one
  // zone it is, at that zone's quality.
  it('labels "Queens" as borough-wide, as coarse as Brooklyn', () => {
    expect(zoneLabelOf('Hillside Ave, Queens, NY, US')).toStrictEqual({
      zone: 'Queens',
      quality: 'borough-wide',
    });
  });

  it.each(['New York City', 'City of New York', '纽约'])(
    'labels the alias "%s" as the one ambiguous NYC zone',
    (locality) => {
      expect(zoneLabelOf(`Broadway, ${locality}, NY, US`)).toStrictEqual({
        zone: 'NYC (borough unknown)',
        quality: 'ambiguous',
      });
    },
  );

  it('labels the alias "布魯克林" as Brooklyn, borough-wide', () => {
    expect(zoneLabelOf('Flatbush Ave, 布魯克林, NY, US')).toStrictEqual({
      zone: 'Brooklyn',
      quality: 'borough-wide',
    });
  });

  // A locality never seen in his weeks fails closed: it keeps its name, so
  // the driver can see it, but is unverified, never a neighborhood by
  // default, so no answer ranks or recommends it.
  it('labels a locality never seen before as unverified, never a neighborhood by default', () => {
    expect(zoneLabelOf('Washington St, Hoboken, NJ, US')).toStrictEqual({
      zone: 'Hoboken',
      quality: 'unverified',
    });
  });

  it('the known list holds neighborhoods and towns, never a borough or the ambiguous locality', () => {
    expect(KNOWN_NEIGHBORHOODS).toContain('Franklin Square');
    expect(KNOWN_NEIGHBORHOODS).not.toContain('Brooklyn');
    expect(KNOWN_NEIGHBORHOODS).not.toContain('Queens');
    expect(KNOWN_NEIGHBORHOODS).not.toContain('New York');
  });

  it('lists the distinct unverified localities, sorted, so a new area shows at startup', () => {
    expect(
      unverifiedZonesOf([
        'Washington St, Hoboken, NJ, US',
        'Avenue D, Brooklyn, NY, US',
        'Main St, Yonkers, NY, US',
        'Unknown',
        'River St, Hoboken, NJ, US',
      ]),
    ).toStrictEqual(['Hoboken', 'Yonkers']);
    expect(unverifiedZonesOf(['Avenue D, Brooklyn, NY, US'])).toStrictEqual([]);
  });
});

describe('countUnreadableDropoffs', () => {
  it('counts a dropoff that is not "Unknown" yet has no zone', () => {
    const dropoffs = [
      'Unknown',
      'Avenue D, Brooklyn, NY, US',
      'CVS (100-02 Queens Boulevard)',
      'Apt 2, 27th St, Astoria, NY, US',
    ];

    expect(countUnreadableDropoffs(dropoffs)).toBe(2);
  });

  it('does not count the app\'s own "Unknown": the app never showed an address there', () => {
    expect(countUnreadableDropoffs(['Unknown', 'Unknown'])).toBe(0);
  });

  it('counts nothing when every dropoff reads', () => {
    expect(countUnreadableDropoffs(['Avenue D, Brooklyn, NY, US'])).toBe(0);
    expect(countUnreadableDropoffs([])).toBe(0);
  });
});

describe('zone labels over golden/runs.csv', () => {
  let runs: readonly Run[];

  beforeAll(async () => {
    runs = (await loadDataStore(GOLDEN_DATA_DIR)).runs;
  });

  const withQuality = (quality: ZoneQuality): Run[] =>
    runs.filter((run) => zoneLabelOf(run.dropoffArea).quality === quality);

  it('splits the 61 golden dropoffs into 33 neighborhood, 17 borough-wide, 1 ambiguous, 10 none, 0 unverified', () => {
    expect(withQuality('neighborhood')).toHaveLength(33);
    expect(withQuality('borough-wide')).toHaveLength(17);
    expect(withQuality('ambiguous')).toHaveLength(1);
    expect(withQuality('none')).toHaveLength(10);
    expect(withQuality('unverified')).toHaveLength(0);
  });

  it('marks every Brooklyn dropoff, and only those, as borough-wide', () => {
    expect(
      new Set(withQuality('borough-wide').map((run) => zoneLabelOf(run.dropoffArea).zone)),
    ).toStrictEqual(new Set(['Brooklyn']));
    expect(runs.filter((run) => run.dropoffArea.includes(', Brooklyn,'))).toHaveLength(17);
  });

  it('marks the one "New York" dropoff (Lexington Ave) as ambiguous', () => {
    expect(withQuality('ambiguous').map((run) => run.dropoffArea)).toStrictEqual([
      'Lexington Ave, New York, NY, US',
    ]);
  });

  it('never prints the bare locality "New York" as a zone', () => {
    expect(runs.map((run) => zoneLabelOf(run.dropoffArea).zone)).not.toContain('New York');
  });

  it('has no unreadable dropoff: all 10 zone-less golden rows are the app\'s "Unknown"', () => {
    expect(countUnreadableDropoffs(runs.map((run) => run.dropoffArea))).toBe(0);
  });
});
