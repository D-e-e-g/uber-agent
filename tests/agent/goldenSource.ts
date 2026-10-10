import { loadDatasetSource } from '../../src/agent/chatCommand.js';
import type { DatasetSource } from '../../src/agent/dataset.js';
import { GOLDEN_DATA_DIR } from '../../src/config.js';

/** The committed golden week as one dataset source: the read model's
 * ground truth for every keyless agent test. Never ./data. */
export function loadGoldenSource(): Promise<DatasetSource> {
  return loadDatasetSource('golden', GOLDEN_DATA_DIR);
}
