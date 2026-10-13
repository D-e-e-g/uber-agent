import { loadDatasetSource } from '../../src/agent/chatCommand.js';
import type { DatasetSource } from '../../src/agent/dataset.js';
import { GOLDEN_WEB_DATA_DIR } from '../../src/config.js';

/** The committed web golden week (golden-web/, the settled totals: M5 D9)
 * as one dataset source: the read model's ground truth for every keyless
 * agent test. Never ./data. */
export function loadGoldenSource(): Promise<DatasetSource> {
  return loadDatasetSource('golden-web', GOLDEN_WEB_DATA_DIR);
}
