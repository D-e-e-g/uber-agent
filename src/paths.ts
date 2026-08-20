import path from 'node:path';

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
