// Zone derivation: the app renders a dropoff (and a canceled run's pickup,
// in the merchant column) as "<street>, <locality>, <state>, <country>", e.g.
// "110th St, South Richmond Hill, NY, US". The locality - a neighborhood, a
// borough, or "New York" for Manhattan - is the zone the driver's "which
// zones pay" questions group by. Derived at query time from the stored
// address, never stored: the address is the fact, the zone is a reading of it.

const ADDRESS_PART_COUNT = 4;
const LOCALITY_INDEX = 1;

/** The zone of an address, or null when the text is not a four-part address
 * (the app's "Unknown", a merchant name, a shape never seen) - unknown is an
 * honest answer, a guess is not. */
export function deriveZone(address: string): string | null {
  const parts = address.split(',').map((part) => part.trim());
  if (parts.length !== ADDRESS_PART_COUNT || parts.some((part) => part === '')) {
    return null;
  }
  return parts[LOCALITY_INDEX] ?? null;
}
