import type { DatasetSource } from '../../src/agent/dataset.js';
import { GOLDEN_DATA_DIR } from '../../src/config.js';
import { loadDataStore } from '../../src/store/csv.js';
import { loadWeather } from '../../src/store/weather.js';

/** The committed golden week as one dataset source: the read model's
 * ground truth for every keyless agent test. Never ./data. */
export async function loadGoldenSource(): Promise<DatasetSource> {
  const [store, weather] = await Promise.all([
    loadDataStore(GOLDEN_DATA_DIR),
    loadWeather(GOLDEN_DATA_DIR),
  ]);
  return { label: 'golden', store, weather };
}
