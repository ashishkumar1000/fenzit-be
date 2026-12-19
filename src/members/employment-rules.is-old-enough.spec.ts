import {
  BANK_ACCOUNT_SHAPE,
  ESI_NUMBER_SHAPE,
  IFSC_SHAPE,
  MIN_AGE_YEARS,
  PAN_SHAPE,
  UAN_SHAPE,
  isOldEnough,
} from './employment-rules';

describe('employment-rules — field shapes', () => {
  it.each([
    [UAN_SHAPE, '123456789012', true],
    [UAN_SHAPE, '12345678901', false],
    [UAN_SHAPE, '1234567890123', false],
    [UAN_SHAPE, '12345678901A', false],
    [BANK_ACCOUNT_SHAPE, '123456789', true],
    [BANK_ACCOUNT_SHAPE, '123456789012345678', true],
    [BANK_ACCOUNT_SHAPE, '12345678', false],
    [BANK_ACCOUNT_SHAPE, '1234567890123456789', false],
    [BANK_ACCOUNT_SHAPE, '12345678A', false],
    [PAN_SHAPE, 'ABCPE1234F', true],
    [PAN_SHAPE, 'abcpe1234f', false],
    [PAN_SHAPE, 'ABCP12345F', false],
    [PAN_SHAPE, 'ABCPE12345', false],
    [IFSC_SHAPE, 'HDFC0001234', true],
    [IFSC_SHAPE, 'HDFC000123', false],
    [IFSC_SHAPE, 'HDF00001234', false],
    [IFSC_SHAPE, 'hdfc0001234', false],
    [IFSC_SHAPE, 'HDFC000123X', true],
    [ESI_NUMBER_SHAPE, '1234567890', true],
    [ESI_NUMBER_SHAPE, '123456789', false],
    [ESI_NUMBER_SHAPE, '12345678901', false],
    [ESI_NUMBER_SHAPE, '12345ABCDE', false],
  ])('shape %s matches %j -> %s', (shape, value, expected) => {
    expect(shape.test(value)).toBe(expected);
  });
});

describe('isOldEnough — the 14th birthday boundary', () => {
  it('accepts exactly the 14th birthday and refuses the day before', () => {
    expect(MIN_AGE_YEARS).toBe(14);
    expect(isOldEnough('2012-04-12', '2026-04-12')).toBe(true);
    expect(isOldEnough('2012-04-12', '2026-04-11')).toBe(false);
  });

  it('accepts anyone older and refuses anyone younger', () => {
    expect(isOldEnough('1990-01-01', '2026-12-18')).toBe(true);
    expect(isOldEnough('2013-01-01', '2026-12-18')).toBe(false);
  });

  it('turns 14 on 1 March in a non-leap year for a 29 Feb birth (stricter reading)', () => {
    // 2012 + 14 = 2026, not a leap year: 29 Feb is treated as 1 Mar.
    expect(isOldEnough('2012-02-29', '2026-02-28')).toBe(false);
    expect(isOldEnough('2012-02-29', '2026-03-01')).toBe(true);

    // 2008 + 14 = 2022, also not a leap year.
    expect(isOldEnough('2008-02-29', '2022-02-28')).toBe(false);
    expect(isOldEnough('2008-02-29', '2022-03-01')).toBe(true);
  });

  it('never treats a future date of birth (including today) as old enough', () => {
    expect(isOldEnough('2026-12-19', '2026-12-18')).toBe(false);
    expect(isOldEnough('2026-12-18', '2026-12-18')).toBe(false);
    expect(isOldEnough('9999-12-31', '2026-12-18')).toBe(false);
  });
});
