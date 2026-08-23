import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { CAPTURE_ROOT } from './config.js';
import type { ScreenshotImage } from './extract/extractImages.js';
import type { VisionImage } from './llm/adapter.js';

// Capture-file concerns: where screenshots live and how they load into
// ScreenshotImage payloads. Shared by the ingest/eval pipeline (cli) and the
// viewer commands without either importing the other.

export const IMAGE_MEDIA_TYPES: Readonly<Record<string, VisionImage['mediaType']>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
};

/** Resolve a capture target - a folder OR an individual image file.
 * Absolute paths stay; ./relative resolves against cwd; bare names live
 * under CAPTURE_ROOT (the iCloud UberCaptures folder). */
export function resolveCaptureTarget(input: string): string {
  if (path.isAbsolute(input)) return input;
  if (input.startsWith('.')) return path.resolve(input);
  return path.join(CAPTURE_ROOT, input);
}

export async function loadScreenshots(capturesDir: string): Promise<ScreenshotImage[]> {
  const names = (await readdir(capturesDir))
    .filter((name) => path.extname(name).toLowerCase() in IMAGE_MEDIA_TYPES)
    .sort();
  if (names.length === 0) {
    throw new Error(`no screenshots (.png/.jpg) found in ${capturesDir}`);
  }
  return Promise.all(
    names.map(async (name) => ({
      file: name,
      mediaType: IMAGE_MEDIA_TYPES[path.extname(name).toLowerCase()] ?? 'image/png',
      base64Data: (await readFile(path.join(capturesDir, name))).toString('base64'),
    })),
  );
}

/** Load explicit capture targets - each a folder (all screenshots inside) OR
 * an individual image file - into one flat batch, in target order. */
export async function loadCaptureTargets(targets: readonly string[]): Promise<ScreenshotImage[]> {
  const perTarget = await Promise.all(
    targets.map(async (target): Promise<ScreenshotImage[]> => {
      const stats = await stat(target);
      if (stats.isDirectory()) {
        return loadScreenshots(target);
      }
      const mediaType = IMAGE_MEDIA_TYPES[path.extname(target).toLowerCase()];
      if (mediaType === undefined) {
        throw new Error(`not an image (.png/.jpg) or folder: ${target}`);
      }
      return [
        {
          file: path.basename(target),
          mediaType,
          base64Data: (await readFile(target)).toString('base64'),
        },
      ];
    }),
  );
  return perTarget.flat();
}
