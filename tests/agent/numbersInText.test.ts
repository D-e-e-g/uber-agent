import { describe, expect, it } from 'vitest';
import type { SqlValue } from '../../src/agent/queryDb.js';
import {
  DATE_PATTERNS,
  matchesCell,
  numbersInText,
  ungroundedNumbers,
  type PrintedNumber,
} from '../../src/agent/numbersInText.js';

// Numbers in an answer (M5 Task 2, D4): every number the model prints must
// be a number the driver can find - in a cited cell (as shown, or as cents
// shown in dollars, at the precision printed) or in the question itself.
// Clock times, hour windows, dates, query ids and ordinals are not claims
// about the data and are exempt. Pure functions, no database.

function printed(raw: string, value: number, decimals: number): PrintedNumber {
  return { raw, value, decimals };
}

function valuesOf(text: string): readonly number[] {
  return numbersInText(text).map((number) => number.value);
}

describe('numbersInText: every number printed in a text', () => {
  it('unit: money with a dollar sign keeps its printed decimals', () => {
    // Act
    const found = numbersInText('You made $34.60 on Friday.');

    // Assert
    expect(found).toHaveLength(1);
    expect(found[0]?.raw).toMatch(/34\.60/);
    expect(found[0]?.value).toBe(34.6);
    expect(found[0]?.decimals).toBe(2);
  });

  it('unit: whole dollars print with zero decimals', () => {
    // Act
    const found = numbersInText('about $35 a shift');

    // Assert
    expect(found).toEqual([expect.objectContaining({ value: 35, decimals: 0 })]);
  });

  it('unit: a plain decimal keeps its decimals', () => {
    // Act
    const found = numbersInText('24.25 miles per run');

    // Assert
    expect(found).toEqual([expect.objectContaining({ value: 24.25, decimals: 2 })]);
  });

  it('unit: an integer has zero decimals', () => {
    // Act
    const found = numbersInText('You logged 61 runs.');

    // Assert
    expect(found).toEqual([expect.objectContaining({ value: 61, decimals: 0 })]);
  });

  it('unit: a percentage is a number with zero decimals and its raw text keeps the sign', () => {
    // Act
    const found = numbersInText('about 6% of runs were cancels');

    // Assert
    expect(found).toHaveLength(1);
    expect(found[0]?.value).toBe(6);
    expect(found[0]?.decimals).toBe(0);
    expect(found[0]?.raw).toMatch(/6%/);
  });

  it('unit: a negative number keeps its sign', () => {
    // Act
    const found = numbersInText('the gap shrank by -14 min');

    // Assert
    expect(found).toEqual([expect.objectContaining({ value: -14, decimals: 0 })]);
  });

  it('unit: a thousands separator is read as one number', () => {
    // Act
    const found = numbersInText('1,234.5 miles in total');

    // Assert
    expect(found).toEqual([expect.objectContaining({ value: 1234.5, decimals: 1 })]);
  });

  it('returns the numbers in the order they are printed', () => {
    // Act
    const values = valuesOf('61 runs made $1,150.88, with 6% cancels and -14 min dead.');

    // Assert
    expect(values).toEqual([61, 1150.88, 6, -14]);
  });

  it('returns nothing for a text with no number', () => {
    // Assert
    expect(numbersInText('Brooklyn (borough-wide) wins.')).toEqual([]);
    expect(numbersInText('')).toEqual([]);
  });

  describe('exempt spans are removed before the numbers are read', () => {
    it('unit: clock times are not numbers', () => {
      // Assert
      expect(valuesOf('Dinner at 8 PM beats lunch.')).toEqual([]);
      expect(valuesOf('You start around 8:30 PM.')).toEqual([]);
      expect(valuesOf('Nothing moves before 17:00.')).toEqual([]);
    });

    it('unit: hour windows are not numbers', () => {
      // Assert
      expect(valuesOf('The 8-10 PM window pays best.')).toEqual([]);
      expect(valuesOf('Hours 17-19 are quiet.')).toEqual([]);
      expect(valuesOf('Hours 17-20 are quiet.')).toEqual([]);
      expect(valuesOf('From 5 to 8 PM it is dead.')).toEqual([]);
    });

    it('unit: dates are not numbers', () => {
      // Assert
      expect(valuesOf('On 2026-06-04 you drove late.')).toEqual([]);
      expect(valuesOf('Jun 4 was the best day.')).toEqual([]);
      expect(valuesOf('June 4, 2026 was the best day.')).toEqual([]);
      expect(valuesOf('6/4 was the best day.')).toEqual([]);
      expect(valuesOf('In 2026 you started.')).toEqual([]);
    });

    it('unit: query ids are not numbers', () => {
      // Assert
      expect(valuesOf('See q1 and q12 for the rows.')).toEqual([]);
    });

    it('unit: ordinals are not numbers', () => {
      // Assert
      expect(valuesOf('The 1st, 2nd, 3rd and 10th rows.')).toEqual([]);
    });

    it('removes only the exempt span, the other numbers stay', () => {
      // Act
      const values = valuesOf('At 8 PM on Jun 4 (q1) you earned $35 over 2 runs, the 3rd best.');

      // Assert
      expect(values).toEqual([35, 2]);
    });

    it('unit: a day range with a month name is one date, not a negative number', () => {
      // Assert: the golden week, as every answer will name it
      expect(valuesOf('Over Jun 1-8 you logged 61 runs.')).toEqual([61]);
      expect(valuesOf('From Jun 1 to Jun 8 you logged 61 runs.')).toEqual([61]);
    });

    it('unit: "between 5 and 9 PM" is one hour window', () => {
      // Assert
      expect(valuesOf('You earn most between 5 and 9 PM.')).toEqual([]);
      expect(valuesOf('17-19 h is quiet.')).toEqual([]);
    });

    it('unit: a bare range with no clock cue is two numbers, each a claim', () => {
      // Assert
      expect(valuesOf('Gaps of 12-15 min are typical.')).toEqual([12, 15]);
      expect(valuesOf('You did 5-9 runs a day.')).toEqual([5, 9]);
      expect(valuesOf('You made $25-30 an hour.')).toEqual([25, 30]);
    });

    it('unit: a year is exempt only after a preposition; a month name needs its capital', () => {
      // Assert
      expect(valuesOf('That is 2026 cents.')).toEqual([2026]);
      expect(valuesOf('That may 15 min matter.')).toEqual([15]);
      expect(valuesOf('May 15 was the best day.')).toEqual([]);
      expect(valuesOf('In 2026 you started.')).toEqual([]);
    });

    it('unit: en dashes and the minus sign read as the plain dash', () => {
      // Assert: "Jun 1–8", "5–9 PM", "Hours 17–19" are exempt; "−14" and "(-14 min)" are negative
      expect(valuesOf('Over Jun 1–8 you logged 61 runs.')).toEqual([61]);
      expect(valuesOf('Between 5–9 PM and Hours 17—19 nothing.')).toEqual([]);
      expect(valuesOf('The gap was −14 min (-14 min).')).toEqual([-14, -14]);
    });

    it('regression (code review 2026-11-21): a word that only starts like AM, PM or a month does not make the number before or after it a time or a date', () => {
      // Assert
      expect(valuesOf('You made about $99 amid a slow week.')).toEqual([99]);
      expect(valuesOf('You took 12 amazing trips, 7 pm sharp.')).toEqual([12]);
      expect(valuesOf('Maybe 20 more trips, or 30 by Mar 3.')).toEqual([20, 30]);
      expect(valuesOf('Since June 4 and Sept. 12, 8 a.m. starts.')).toEqual([]);
    });

    it('unit: a caller may keep fewer exemptions: with the date patterns alone, a clock time, a slash date and an ordinal are numbers again', () => {
      // Act
      const found = numbersInText(
        'On Sep 28 (2026-09-28) the 3rd zone took 3/5 of 8 PM.',
        DATE_PATTERNS,
      );

      // Assert
      expect(found.map((number) => number.value)).toEqual([3, 3, 5, 8]);
    });

    it('unit: a comma between two small numbers separates them, it is not a thousands mark', () => {
      // Assert
      expect(valuesOf('Rows 1,4 and 2,3 are thin.')).toEqual([1, 4, 2, 3]);
      expect(valuesOf('12 runs,15 cancels.')).toEqual([12, 15]);
    });
  });
});

describe('matchesCell: a printed number against one cell, as shown or cents-to-dollars, at printed precision', () => {
  it('unit: with zero decimals the cell, or the cell in dollars, rounds to the value; a count off by one is a miss', () => {
    // Arrange
    const aboutThirtyFive = printed('$35', 35, 0);
    const fortyEight = printed('48', 48, 0);

    // Assert
    expect(matchesCell(aboutThirtyFive, 3460)).toBe(true);
    expect(matchesCell(aboutThirtyFive, 34.6)).toBe(true);
    expect(matchesCell(aboutThirtyFive, 3549)).toBe(true);
    expect(matchesCell(fortyEight, 48)).toBe(true);
    expect(matchesCell(fortyEight, 47.6)).toBe(true);
    expect(matchesCell(fortyEight, 47)).toBe(false);
    expect(matchesCell(fortyEight, 46)).toBe(false);
  });

  it('unit: with decimals the cell rounded to that many decimals must equal the value', () => {
    // Assert
    expect(matchesCell(printed('$33.56', 33.56, 2), 3355.88)).toBe(true);
    expect(matchesCell(printed('$33.6', 33.6, 1), 3355.88)).toBe(true);
    expect(matchesCell(printed('24.25', 24.25, 2), 24.25)).toBe(true);
    expect(matchesCell(printed('34.60', 34.6, 2), 34.61)).toBe(false);
    expect(matchesCell(printed('34.60', 34.6, 2), 3461)).toBe(false);
  });

  it('unit: a derived percentage matches none of the cells it was computed from', () => {
    // Arrange
    const sixPercent = printed('6%', 6, 0);

    // Assert
    for (const cell of [48, 3, 61]) {
      expect(matchesCell(sixPercent, cell)).toBe(false);
    }
  });

  it('unit: a bare count or percentage never reads as cents, only money and decimals do', () => {
    // Assert: 620 cents is $6.20, which does not ground "6%" or "6 runs"
    expect(matchesCell(printed('6%', 6, 0), 620)).toBe(false);
    expect(matchesCell(printed('6', 6, 0), 620)).toBe(false);
    expect(matchesCell(printed('12', 12, 0), 1234)).toBe(false);
    expect(matchesCell(printed('$6', 6, 0), 620)).toBe(true);
    expect(matchesCell(printed('6.2', 6.2, 1), 620)).toBe(true);
  });

  it('unit: a percentage also matches a share cell shown in percent', () => {
    // Assert: 3 of 48 runs is 0.0625, printed "6%" or "6.3%"
    expect(matchesCell(printed('6%', 6, 0), 0.0625)).toBe(true);
    expect(matchesCell(printed('6.3%', 6.3, 1), 0.0625)).toBe(true);
    expect(matchesCell(printed('6%', 6, 0), 0.08)).toBe(false);
  });

  it('unit: a half-unit tie at the printed precision is still a match, either way', () => {
    // Assert
    expect(matchesCell(printed('-14', -14, 0), -14.5)).toBe(true);
    expect(matchesCell(printed('-15', -15, 0), -14.5)).toBe(true);
    expect(matchesCell(printed('33.56', 33.56, 2), 33.555)).toBe(true);
  });
});

describe('ungroundedNumbers: the printed numbers of an answer that no cell and no question number carries', () => {
  const NO_CELLS: readonly SqlValue[] = [];

  it('unit: a number printed in the question is not ungrounded', () => {
    // Act
    const ungrounded = ungroundedNumbers(
      'Top 3 rules: avoid short trips, stay in Brooklyn, skip lunch.',
      'What are the top 3 accept/avoid rules worth testing?',
      NO_CELLS,
    );

    // Assert
    expect(ungrounded).toEqual([]);
  });

  it('unit: a cents cell shown in dollars is grounded', () => {
    // Act
    const ungrounded = ungroundedNumbers(
      'You averaged $33.56 per hour.',
      'What is my $/hr?',
      [3355.88],
    );

    // Assert
    expect(ungrounded).toEqual([]);
  });

  it('unit: a string cell that is entirely a number counts, a range or a clock time does not', () => {
    // Assert: "48" grounds 48
    expect(ungroundedNumbers('48 runs.', 'How many?', ['48'])).toEqual([]);
    // Assert: "17-20" grounds neither 17 nor 20
    expect(ungroundedNumbers('Row 17 is the one.', 'Which row?', ['17-20'])).toEqual([
      expect.objectContaining({ value: 17 }),
    ]);
    // Assert: "6:30 PM" grounds neither 6 nor 30
    expect(ungroundedNumbers('30 runs.', 'How many?', ['6:30 PM'])).toEqual([
      expect.objectContaining({ value: 30 }),
    ]);
  });

  it('regression (snapshot pass 2026-10-16, Q2): a rate rounded to the dime but printed to the cent is ungrounded; the cell to the cent, or a whole dollar it rounds to, is grounded', () => {
    // Arrange: active $/hr cells in cents per hour
    const rates: readonly SqlValue[] = [2623.37, 2263.1, 2031.2];
    const question = 'What hours should I drive?';

    // Act + Assert: what the model wrote
    expect(
      ungroundedNumbers(
        'Evenings about $26.20/hr, then about $22.60/hr and about $20.30/hr.',
        question,
        rates,
      ).map((number) => number.raw),
    ).toEqual(['$26.20', '$22.60', '$20.30']);
    // Assert: the cells to the cent
    expect(
      ungroundedNumbers('Evenings $26.23/hr, then $22.63/hr and $20.31/hr.', question, rates),
    ).toEqual([]);
    // Assert: a whole dollar the cell rounds to
    expect(ungroundedNumbers('Evenings about $26/hr.', question, rates)).toEqual([]);
  });

  it('regression (snapshot pass 2026-10-16, Q3): a count of rows the model made itself is ungrounded, however many rows there are', () => {
    // Arrange: nine thick zones and 33 thin ones, as n cells
    const counts: readonly SqlValue[] = [
      61,
      12,
      10,
      10,
      9,
      6,
      5,
      5,
      5,
      ...Array.from({ length: 33 }, (_, index) => (index % 4) + 1),
    ];

    // Act
    const ungrounded = ungroundedNumbers(
      'The other 33 zones have under 5 runs each, so they are reported but not ranked.',
      'Where should I take orders to?',
      [],
      counts,
    );

    // Assert
    expect(ungrounded.map((number) => number.value)).toEqual([33]);
  });

  it("unit: a string cell with digits printed verbatim is the data's own label, not a claim", () => {
    // Assert: the hour_window label "17-20" and the start_time "6:30 PM" came from the cells
    expect(
      ungroundedNumbers('The 17-20 window and the 6:30 PM start pay best.', 'When?', [
        '17-20',
        '6:30 PM',
      ]),
    ).toEqual([]);
    // Assert: a range the cells do not carry is still two claims
    expect(
      ungroundedNumbers('The 12-15 window pays best.', 'When?', ['17-20']).map((n) => n.value),
    ).toEqual([12, 15]);
  });

  it('unit: null and other strings are ignored, numeric cells count', () => {
    // Act
    const ungrounded = ungroundedNumbers('Brooklyn: 15 runs, $1,150.88 total.', 'Where?', [
      null,
      'Brooklyn',
      15,
      115088,
    ]);

    // Assert
    expect(ungrounded).toEqual([]);
  });

  it('unit: a percentage is never grounded by a count cell, only by a value cell', () => {
    // Assert: n_days 6 does not ground "6%"; a share cell 0.06 does
    expect(
      ungroundedNumbers('About 6% were cancels over 6 days.', 'How many?', [], [6]).map(
        (number) => number.raw,
      ),
    ).toEqual(['6%']);
    expect(ungroundedNumbers('About 6% were cancels.', 'How many?', [0.06], [6])).toEqual([]);
    expect(ungroundedNumbers('About 6% were cancels.', 'How many?', [6], [])).toEqual([]);
  });

  it('unit: money is never grounded by a count cell: a count of 1 is not one cent shown as $0', () => {
    // Assert: a group count of 1 does not ground "$0"; a cents cell 1 does
    expect(
      ungroundedNumbers('Brooklyn leads with $0 in tips.', 'Where?', [1450], [100, 1]).map(
        (number) => number.raw,
      ),
    ).toEqual(['$0']);
    expect(ungroundedNumbers('Brooklyn leads with $0 in tips.', 'Where?', [1], [])).toEqual([]);
  });

  it('unit: one invented number is named, the grounded ones are not', () => {
    // Act
    const ungrounded = ungroundedNumbers(
      'You logged 61 runs; about 6% were cancels.',
      'How many runs did I log?',
      [61],
    );

    // Assert
    expect(ungrounded).toHaveLength(1);
    expect(ungrounded[0]?.raw).toMatch(/6%/);
    expect(ungrounded[0]?.value).toBe(6);
  });

  it('keeps the printed order when several numbers are ungrounded', () => {
    // Act
    const ungrounded = ungroundedNumbers('About 50 runs and $90 a day.', 'How many?', [61]);

    // Assert
    expect(ungrounded.map((number) => number.value)).toEqual([50, 90]);
  });
});
