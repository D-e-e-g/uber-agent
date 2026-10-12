import path from 'node:path';
import { GOLDEN_DATA_DIR } from './config.js';

// The deployment platform (darwin) defaults to case-insensitive filesystems,
// where /x/golden and /x/GOLDEN are the same directory: fold case there (and
// on win32) so a case-variant spelling cannot slip past a containment guard.
// Over-refusal on a rare case-sensitive volume is the safe direction for a
// guard. Symlinks are deliberately not chased - every dir flag is compared
// as resolved (path.resolve, no realpath).
const IS_CASE_FOLDING_PLATFORM = process.platform === 'darwin' || process.platform === 'win32';

function canonical(target: string): string {
  const resolved = path.resolve(target);
  return IS_CASE_FOLDING_PLATFORM ? resolved.toLowerCase() : resolved;
}

/** True when child IS parent or sits anywhere under it. Case-folded string
 * containment on resolved paths (see above). Shared by the ingest guards and
 * the golden eval's cache-overlap guard so the refusal surfaces cannot
 * drift. */
export function isSameOrInside(child: string, parent: string): boolean {
  const childRoot = canonical(child);
  const parentRoot = canonical(parent);
  return childRoot === parentRoot || childRoot.startsWith(parentRoot + path.sep);
}

/** Every write path refuses the committed golden dir (hand-verified
 * read-only ground truth): one wording, one check. `action` reads like
 * "ingest" or "type minutes", completing "... into the live store". */
export function assertOutsideGoldenDir(dataRoot: string, action: string): void {
  if (!isSameOrInside(dataRoot, GOLDEN_DATA_DIR)) return;
  throw new Error(
    `data dir ${dataRoot} is at or inside the golden dir ${GOLDEN_DATA_DIR}, which is ` +
      `hand-verified read-only ground truth - ${action} into the live store ` +
      '(default ./data) or pass --data with a directory outside it',
  );
}
