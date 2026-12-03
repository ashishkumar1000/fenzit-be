import { formatInr, formatInrPaise } from './format-inr';

describe('formatInrPaise', () => {
  it.each([
    [0, '0.00'],
    [1, '0.01'],
    [99, '0.99'],
    [100, '1.00'],
    [3500000, '35,000.00'],
    [20000000, '2,00,000.00'],
    [123456789012, '1,23,45,67,890.12'],
  ])('formats %i paise as %s', (paise, words) => {
    expect(formatInrPaise(paise)).toBe(words);
  });

  it('keeps a negative sign on a refund-style figure', () => {
    expect(formatInrPaise(-150)).toBe('-1.50');
  });
});

describe('formatInr', () => {
  it('keeps the payslip’s rupee formatting', () => {
    expect(formatInr(200000)).toBe('2,00,000.00');
    expect(formatInr(0)).toBe('0.00');
  });
});
