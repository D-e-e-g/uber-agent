import { readFile, readdir } from 'node:fs/promises';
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
