import path from 'node:path';

/** True when child IS parent or sits anywhere under it. Pure string
 * containment on resolved paths - symlinks are not chased, matching how
 * every dir flag is resolved (path.resolve, no realpath). Shared by the
 * ingest guards and the golden eval's cache-overlap guard so the two
 * refusal surfaces cannot drift. */
export function isSameOrInside(child: string, parent: string): boolean {
  const childRoot = path.resolve(child);
  const parentRoot = path.resolve(parent);
  return childRoot === parentRoot || childRoot.startsWith(parentRoot + path.sep);
}
