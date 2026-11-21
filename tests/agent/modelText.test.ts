import { describe, expect, it } from 'vitest';
import { stripControlCharacters } from '../../src/agent/protocol.js';

// Model-written text made safe to print: nothing in it may restyle the
// terminal, reorder the line or start a new one.

const char = (code: number): string => String.fromCharCode(code);

describe('stripControlCharacters: model text made safe to print', () => {
  it('unit: drops the C0 controls and DEL, an ANSI escape included', () => {
    expect(stripControlCharacters(`a${char(0x1b)}[2Jb${char(0x07)}c${char(0x7f)}`)).toBe('a[2Jbc');
  });

  it('regression (code review 2026-11-21): drops the C1 controls, the line and paragraph separators and the bidi overrides', () => {
    const hostile = `Mornings ${char(0x9b)}Hrank ${char(0x202e)}highest${char(0x202c)}.${char(0x2028)}Keep${char(0x2029)} doing${char(0x2066)}x${char(0x2069)}`;

    expect(stripControlCharacters(hostile)).toBe('Mornings Hrank highest.Keep doingx');
  });

  it('unit: keeps newlines only when asked', () => {
    expect(stripControlCharacters('a\nb')).toBe('ab');
    expect(stripControlCharacters('a\nb', true)).toBe('a\nb');
  });
});
