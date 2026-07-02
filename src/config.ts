import os from 'node:os';
import path from 'node:path';

export const CAPTURE_ROOT = path.join(
  os.homedir(),
  'Library/Mobile Documents/com~apple~CloudDocs/UberCaptures',
);
