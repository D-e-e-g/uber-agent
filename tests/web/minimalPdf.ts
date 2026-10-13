// A hand-built PDF 1.4 (one page or several) for text-layer tests: every part is one
// `Tj` show at its own (x, y) in Helvetica 11, so a test states exactly where
// each word sits on the page. No embedded fonts, no compression; the xref
// offsets are byte-exact so a strict reader needs no repair pass.

export interface PdfTextPart {
  x: number;
  text: string;
}

export interface PdfTextLine {
  /** Baseline height in points from the page bottom (792 is the top edge). */
  y: number;
  parts: readonly PdfTextPart[];
}

const HEADER = '%PDF-1.4\n';
const OFFSET_DIGITS = 10;

/** PDF literal strings reserve `(`, `)` and `\`. */
function escapePdfText(text: string): string {
  return text.replace(/[\\()]/g, (char) => `\\${char}`);
}

function contentStreamOf(lines: readonly PdfTextLine[]): string {
  return lines
    .flatMap((line) =>
      line.parts.map(
        (part) =>
          `BT /F1 11 Tf ${String(part.x)} ${String(line.y)} Td (${escapePdfText(part.text)}) Tj ET`,
      ),
    )
    .join('\n');
}

/** A valid single-page PDF showing each part at its position. */
export function minimalPdf(lines: readonly PdfTextLine[]): Buffer {
  return minimalPdfPages([lines]);
}

/** A valid PDF with one page per entry, in that order. Objects: catalog,
 * pages, then a page and its content stream per entry, the font last. */
export function minimalPdfPages(pages: readonly (readonly PdfTextLine[])[]): Buffer {
  const fontObject = 3 + pages.length * 2;
  const pageObjects = pages.map((_, index) => 3 + index * 2);
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pageObjects.map((id) => `${String(id)} 0 R`).join(' ')}] /Count ${String(pages.length)} >>`,
    ...pages.flatMap((lines, index) => {
      const content = contentStreamOf(lines);
      const contentObject = pageObjects[index] === undefined ? 0 : pageObjects[index] + 1;
      return [
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${String(fontObject)} 0 R >> >> /Contents ${String(contentObject)} 0 R >>`,
        `<< /Length ${String(Buffer.byteLength(content, 'latin1'))} >>\nstream\n${content}\nendstream`,
      ];
    }),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  const { body, offsets } = objects.reduce(
    (acc, object, index) => ({
      body: `${acc.body}${String(index + 1)} 0 obj\n${object}\nendobj\n`,
      offsets: [...acc.offsets, Buffer.byteLength(acc.body, 'latin1')],
    }),
    { body: HEADER, offsets: [] as number[] },
  );
  const xrefOffset = Buffer.byteLength(body, 'latin1');
  const xref = [
    'xref',
    `0 ${String(objects.length + 1)}`,
    '0000000000 65535 f ',
    ...offsets.map((offset) => `${String(offset).padStart(OFFSET_DIGITS, '0')} 00000 n `),
  ].join('\n');
  const trailer = `trailer\n<< /Size ${String(objects.length + 1)} /Root 1 0 R >>\nstartxref\n${String(xrefOffset)}\n%%EOF\n`;
  return Buffer.from(`${body}${xref}\n${trailer}`, 'latin1');
}
