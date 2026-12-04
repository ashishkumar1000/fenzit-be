import { dayLabel } from './month-label';

describe('dayLabel', () => {
  it.each([
    ['2026-09-30', '30 Sep 2026'],
    ['2026-01-05', '5 Jan 2026'],
    ['2028-02-29', '29 Feb 2028'],
    ['2026-12-31', '31 Dec 2026'],
    ['2026-10-01', '1 Oct 2026'],
  ])('%s reads %s', (input, expected) => {
    expect(dayLabel(input)).toBe(expected);
  });
});
