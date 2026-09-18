/** The message of whatever was thrown - an Error's own, or the value rendered
 * as text when something threw a non-Error. For rewrapping caught failures
 * with context, never for swallowing them. */
export function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
