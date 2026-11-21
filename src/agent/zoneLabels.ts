import { deriveZone } from '../zones.js';

// Honest zone labels: how much a derived zone can be trusted as a place.
// The app prints one locality per address, and localities are not all the
// same size - so a zone never travels without its quality.
//
// Vocabulary
// - zone: the locality `deriveZone` reads out of an address; where a run
//   ENDED when read from a dropoff.
// - zone quality: how fine that locality is.
//   - neighborhood: a named neighborhood or town (Astoria, Franklin Square).
//   - borough-wide: the locality is a whole borough - the app prints
//     "Brooklyn" for every Brooklyn address, from Greenpoint to Canarsie.
//     Coarse: comparable to all of Queens, not to one Queens neighborhood.
//   - ambiguous: "New York" - the app names no borough and no neighborhood.
//     Shown as "NYC (borough unknown)" so it is never read as Manhattan: the
//     golden week has pickups printed "Astoria Blvd, New York" and "Main St,
//     New York", both Queens street names.
//   - unverified: a locality never seen in his weeks. It keeps its name so
//     the driver can see it, but fails closed (diagnosis step 6): never a
//     neighborhood by default, so no answer ranks or recommends it until
//     it is added to the known list.
//   - none: no zone could be read.
// - alias: a second spelling the app prints for one place ("Queens", "New
//   York City", "City of New York", "纽约", "布魯克林" in his weeks). Each
//   reads as the one zone it is, at that zone's quality.
// - unreadable dropoff: a dropoff that is not the app's own "Unknown" yet
//   has no zone - an address shape the reader has not seen. Counted, so a
//   silent hole in zone coverage shows.

export type ZoneQuality = 'neighborhood' | 'borough-wide' | 'ambiguous' | 'unverified' | 'none';

/** The qualities of a place he can choose to take orders to: a
 * neighborhood or a borough. An ambiguous zone ("NYC (borough unknown)"),
 * an unverified locality and an unreadable dropoff are reported, never
 * ranked or recommended. */
export const CHOOSABLE_ZONE_QUALITIES: readonly ZoneQuality[] = ['neighborhood', 'borough-wide'];

/** A zone and how far to trust it as a place: there is no zone exactly when
 * the quality is 'none'. */
export type ZoneLabel =
  | { readonly zone: string; readonly quality: Exclude<ZoneQuality, 'none'> }
  | { readonly zone: null; readonly quality: 'none' };

/** Localities the app prints for a whole borough. Brooklyn and Queens have
 * been seen in the stored weeks; the Bronx and Staten Island are addressed
 * the same way by the postal service. */
const BOROUGH_WIDE_LOCALITIES: ReadonlySet<string> = new Set([
  'Brooklyn',
  'Queens',
  'Bronx',
  'Staten Island',
]);
const AMBIGUOUS_LOCALITY = 'New York';
export const AMBIGUOUS_ZONE_TEXT = 'NYC (borough unknown)';

/** The other spellings the app has printed for one place, each mapped to
 * the locality it is. */
const LOCALITY_ALIASES: ReadonlyMap<string, string> = new Map([
  ['New York City', AMBIGUOUS_LOCALITY],
  ['City of New York', AMBIGUOUS_LOCALITY],
  ['纽约', AMBIGUOUS_LOCALITY],
  ['布魯克林', 'Brooklyn'],
]);

/** The neighborhoods and towns his dropoffs and pickups have named, in
 * Queens and over the Nassau line: the only localities read as a
 * neighborhood. A new one is unverified until it is added here. */
export const KNOWN_NEIGHBORHOODS: readonly string[] = [
  'Arverne',
  'Astoria',
  'Bellerose',
  'Cambria Heights',
  'College Point',
  'Corona',
  'East Elmhurst',
  'Elmhurst',
  'Elmont',
  'Floral Park',
  'Flushing',
  'Forest Hills',
  'Franklin Square',
  'Freeport',
  'Fresh Meadows',
  'Garden City',
  'Glen Oaks',
  'Glendale',
  'Great Neck Plaza',
  'Hollis',
  'Howard Beach',
  'Jackson Heights',
  'Jamaica',
  'Kew Gardens',
  'Long Island City',
  'Manhasset',
  'Maspeth',
  'Middle Village',
  'New Hyde Park',
  'Ozone Park',
  'Queens Village',
  'Rego Park',
  'Richmond Hill',
  'Ridgewood',
  'Rosedale',
  'Roslyn',
  'Saint Albans',
  'South Ozone Park',
  'South Richmond Hill',
  'South Valley Stream',
  'Springfield Gardens',
  'Valley Stream',
  'West Hempstead',
  'Whitestone',
  'Woodhaven',
  'Woodside',
];
const KNOWN_NEIGHBORHOOD_SET: ReadonlySet<string> = new Set(KNOWN_NEIGHBORHOODS);
/** What the app prints for a dropoff it has no address for (canceled runs). */
const APP_UNKNOWN_DROPOFF = 'Unknown';

const NO_ZONE: ZoneLabel = { zone: null, quality: 'none' };

/** The zone of an address together with its quality. */
export function zoneLabelOf(address: string): ZoneLabel {
  const printed = deriveZone(address);
  if (printed === null) return NO_ZONE;
  const locality = LOCALITY_ALIASES.get(printed) ?? printed;
  if (locality === AMBIGUOUS_LOCALITY) return { zone: AMBIGUOUS_ZONE_TEXT, quality: 'ambiguous' };
  if (BOROUGH_WIDE_LOCALITIES.has(locality)) return { zone: locality, quality: 'borough-wide' };
  if (KNOWN_NEIGHBORHOOD_SET.has(locality)) return { zone: locality, quality: 'neighborhood' };
  return { zone: locality, quality: 'unverified' };
}

/** How many dropoffs are not the app's "Unknown" yet read as no zone. */
export function countUnreadableDropoffs(dropoffs: readonly string[]): number {
  return dropoffs.filter(
    (dropoff) => dropoff !== APP_UNKNOWN_DROPOFF && zoneLabelOf(dropoff).quality === 'none',
  ).length;
}

/** The distinct localities read as unverified, sorted, so a week in a new
 * area shows at startup as names to add to the known list. */
export function unverifiedZonesOf(dropoffs: readonly string[]): readonly string[] {
  const zones = dropoffs.flatMap((dropoff) => {
    const label = zoneLabelOf(dropoff);
    return label.quality === 'unverified' ? [label.zone] : [];
  });
  return [...new Set(zones)].sort((a, b) => a.localeCompare(b));
}
