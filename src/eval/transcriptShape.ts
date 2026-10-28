// The structural markdown of the capability transcript: the one shape the
// renderer (capability.ts) writes and the verdicts tally (verdicts.ts)
// reads back. Model text only ever appears inside ```text fences the model
// cannot close, so outside a fence every heading here is the renderer's.

export const ANSWERS_HEADING = '## Answers';
export const DETAILS_HEADING = '## Details';
export const CHECKS_HEADING = '#### Mechanical checks';
export const VERDICT_HEADING = '#### Driver verdict';
export const PENDING_VERDICT = '_pending_';
export const CHECKS_TABLE_HEADER = '| check | pass | detail |';
export const CHECKS_TABLE_RULE = '| --- | --- | --- |';
/** The header line his tally rewrites. */
export const DRIVER_VERDICT_LINE = 'Driver verdict:';
export const PENDING_HEADER_LINE = `${DRIVER_VERDICT_LINE} ${PENDING_VERDICT} (grading per prds/capability-test.md, one line per answered question under Details)`;
/** A question's heading in both sections. */
export const QUESTION_HEADING = /^### Q(\d+): /;
export const FENCE = '```';

export function questionHeadingOf(number: number, title: string): string {
  return `### Q${String(number)}: ${title}`;
}

export function checkRowOf(name: string, pass: boolean, detail: string): string {
  return `| ${name} | ${pass ? 'pass' : 'fail'} | ${detail} |`;
}

/** A section heading of level two to four (the renderer's structure). */
export function isHeading(line: string): boolean {
  return /^#{2,4} /.test(line);
}

/** Whether each line sits inside a fenced block: the renderer's fences
 * open and close on a line starting with the fence marker, indented under
 * a list item (the rejected replies) or not. */
export function fencedLinesOf(lines: readonly string[]): readonly boolean[] {
  let inside = false;
  return lines.map((line) => {
    if (line.trimStart().startsWith(FENCE)) {
      inside = !inside;
      return true;
    }
    return inside;
  });
}
