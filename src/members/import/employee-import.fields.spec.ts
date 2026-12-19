import { Role } from '../../common/enums/role.enum';
import {
  checkDob,
  cleanMobile,
  cleanText,
  closestMatch,
  editDistance,
  hasTwoDigitYear,
  isExponentText,
  matchRole,
  parseDmy,
  startsWithFormulaChar,
} from './employee-import.fields';

describe('employee import cell fields', () => {
  describe('cleanMobile', () => {
    it.each([
      ['9876543210', '9876543210'],
      ['98765 43210', '9876543210'],
      ['98765-43210', '9876543210'],
      ['(98765) 43210', '9876543210'],
      ['+91 98765 43210', '9876543210'],
      ['919876543210', '9876543210'],
      ['09876543210', '9876543210'],
    ])('cleans %j to %j', (raw, expected) => {
      expect(cleanMobile(raw)).toBe(expected);
    });

    it.each([
      '5876543210',
      '987654321',
      '98765432101',
      '98765ABCDE',
      '',
      '9.87654E+09',
    ])('rejects %j', (raw) => {
      expect(cleanMobile(raw)).toBeNull();
    });
  });

  it('recognises Excel exponent text and never treats it as a real number', () => {
    expect(isExponentText('9.87654E+09')).toBe(true);
    expect(isExponentText(' 1.5e-3 ')).toBe(true);
    expect(isExponentText('9876543210')).toBe(false);
    expect(isExponentText('12E')).toBe(false);
  });

  it('cleans non-breaking spaces and trims, treating missing as empty', () => {
    expect(cleanText(undefined)).toBe('');
    expect(cleanText(' \u00a0 Asha \u00a0 ')).toBe('Asha');
  });

  it.each(['=SUM(A1)', '+1', '-1', '@cmd', '\tx', '\rx', '\nx'])(
    'flags %j as starting with a formula character',
    (text) => {
      expect(startsWithFormulaChar(text)).toBe(true);
    },
  );

  it('does not flag ordinary text as a formula', () => {
    expect(startsWithFormulaChar('Asha Rao')).toBe(false);
    expect(startsWithFormulaChar('')).toBe(false);
  });

  it('computes edit distance and finds a close match case-insensitively', () => {
    expect(editDistance('kitten', 'sitting')).toBe(3);
    expect(editDistance('', 'abc')).toBe(3);

    expect(closestMatch('Admn', ['Employee', 'Admin', 'Viewer'])).toBe('Admin');
    expect(closestMatch('admn', ['Admin'])).toBe('Admin');
    expect(closestMatch('Boss', ['Employee', 'Admin', 'Viewer'])).toBeNull();
    expect(closestMatch('x', [])).toBeNull();
  });

  describe('matchRole', () => {
    it('defaults a blank cell to Employee', () => {
      expect(matchRole('')).toEqual({ value: Role.EMPLOYEE });
    });

    it('maps the three options regardless of case', () => {
      expect(matchRole('employee')).toEqual({ value: Role.EMPLOYEE });
      expect(matchRole('ADMIN')).toEqual({ value: Role.COMPANY_ADMIN });
      expect(matchRole('Viewer')).toEqual({ value: Role.VIEWER });
    });

    it('suggests a near role and otherwise lists the valid roles', () => {
      expect(matchRole('Admn')).toEqual({
        error: '"Admn" is not a valid role. Did you mean "Admin"?',
      });
      expect(matchRole('Boss')).toEqual({
        error:
          '"Boss" is not a valid role. Please choose Employee, Admin or Viewer.',
      });
    });
  });

  describe('dates', () => {
    it('detects a two-digit year in both slash and dash forms', () => {
      expect(hasTwoDigitYear('05/01/95')).toBe(true);
      expect(hasTwoDigitYear('5-1-26')).toBe(true);
      expect(hasTwoDigitYear(' 05/01/95 ')).toBe(true);
      expect(hasTwoDigitYear('05/01/1995')).toBe(false);
      expect(hasTwoDigitYear('2026')).toBe(false);
    });

    it('parses real DD/MM/YYYY dates, including leap days, and rejects rollovers', () => {
      expect(parseDmy('5/1/2026')).toBe('2026-01-05');
      expect(parseDmy('29/02/2024')).toBe('2024-02-29');
      expect(parseDmy('29/02/2026')).toBeNull();
      expect(parseDmy('31/04/2026')).toBeNull();
      expect(parseDmy('2026-01-05')).toBeNull();
      expect(parseDmy('01/13/2026')).toBeNull();
      expect(parseDmy('not a date')).toBeNull();
    });

    it('checkDob rejects invalid, today, future and under-14 dates', () => {
      expect(checkDob('bad', '2026-12-05')).toBeNull();
      expect(checkDob('05/12/2026', '2026-12-05')).toBeNull();
      expect(checkDob('06/12/2026', '2026-12-05')).toBeNull();
      expect(checkDob('06/12/2012', '2026-12-05')).toBeNull();
    });

    it('checkDob accepts the exact 14th birthday', () => {
      expect(checkDob('05/12/2012', '2026-12-05')).toBe('2012-12-05');
    });

    it('checkDob treats a 29 Feb birthday as turning 14 on 1 Mar in a non-leap year', () => {
      expect(checkDob('29/02/2012', '2026-02-28')).toBeNull();
      expect(checkDob('29/02/2012', '2026-03-01')).toBe('2012-02-29');
    });
  });
});
