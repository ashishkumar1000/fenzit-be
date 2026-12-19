import type { ParsedRow } from './employee-import.parse';
import {
  dateOfBirthField,
  joinDateField,
  optionalNumeric,
  optionalShape,
  type FieldReport,
} from './employee-import.row-fields';

function reporter() {
  const calls: [string, string][] = [];
  const report: FieldReport = (key, message) => calls.push([key, message]);
  return { calls, report };
}

describe('employee import row date and optional field rules', () => {
  describe('joinDateField', () => {
    const TODAY = '2026-12-05';
    const run = (raw: string | undefined) => {
      const errors = reporter();
      const warnings = reporter();
      const value = joinDateField(raw, TODAY, errors.report, warnings.report);
      return { value, errors: errors.calls, warnings: warnings.calls };
    };

    it.each([undefined, '', '  '])('treats %p as no joining date', (raw) => {
      expect(run(raw)).toEqual({ value: null, errors: [], warnings: [] });
    });

    it('asks for a 4-digit year instead of guessing a century', () => {
      const r = run('05/01/95');
      expect(r.value).toBeNull();
      expect(r.errors).toEqual([
        [
          'dateOfJoining',
          'Please enter the year using all 4 digits. Example: 05/01/2026.',
        ],
      ]);
    });

    it('rejects a malformed or impossible date', () => {
      const r = run('31/04/2026');
      expect(r.value).toBeNull();
      expect(r.errors).toEqual([
        [
          'dateOfJoining',
          'Please enter a valid joining date in DD/MM/YYYY format. Example: 05/01/2026.',
        ],
      ]);
    });

    it('rejects a joining date more than a year ahead, and accepts the exact boundary', () => {
      const tooFar = run('07/12/2027');
      expect(tooFar.value).toBe('2027-12-07');
      expect(tooFar.errors).toEqual([
        [
          'dateOfJoining',
          'Joining date cannot be more than one year from today.',
        ],
      ]);

      const boundary = run('06/12/2027');
      expect(boundary.value).toBe('2027-12-06');
      expect(boundary.errors).toEqual([]);
      expect(boundary.warnings).toHaveLength(1);
    });

    it('warns (but keeps) a future date within a year', () => {
      const r = run('06/01/2027');
      expect(r.value).toBe('2027-01-06');
      expect(r.errors).toEqual([]);
      expect(r.warnings).toEqual([
        [
          'dateOfJoining',
          "This employee's joining date is in the future. This is allowed for employees who will join later.",
        ],
      ]);
    });

    it('accepts today and a past date without a warning', () => {
      expect(run('05/12/2026')).toEqual({
        value: '2026-12-05',
        errors: [],
        warnings: [],
      });
      expect(run('01/04/2025')).toEqual({
        value: '2025-04-01',
        errors: [],
        warnings: [],
      });
    });
  });

  describe('dateOfBirthField', () => {
    const TODAY = '2026-12-05';
    const run = (raw: string | undefined) => {
      const errors = reporter();
      const value = dateOfBirthField(raw, TODAY, errors.report);
      return { value, errors: errors.calls };
    };

    it('treats blank as no date of birth', () => {
      expect(run('  ')).toEqual({ value: null, errors: [] });
    });

    it('rejects a two-digit year and an invalid date', () => {
      expect(run('20/03/95').errors).toEqual([
        [
          'dateOfBirth',
          'Please enter the year using all 4 digits. Example: 20/03/1995.',
        ],
      ]);
      expect(run('30/02/1995').errors).toEqual([
        [
          'dateOfBirth',
          'Please enter a valid date of birth in DD/MM/YYYY format.',
        ],
      ]);
    });

    it('rejects today or a future date of birth', () => {
      expect(run('05/12/2026').errors).toEqual([
        ['dateOfBirth', 'Date of birth cannot be today or a future date.'],
      ]);
      expect(run('06/12/2026').errors).toEqual([
        ['dateOfBirth', 'Date of birth cannot be today or a future date.'],
      ]);
    });

    it('rejects an employee younger than 14 and accepts exactly 14', () => {
      expect(run('06/12/2012').errors).toEqual([
        ['dateOfBirth', 'The employee must be at least 14 years old.'],
      ]);
      expect(run('05/12/2012')).toEqual({ value: '2012-12-05', errors: [] });
    });
  });

  describe('optionalShape', () => {
    it('treats empty as optional and validates a present value', () => {
      const { calls, report } = reporter();
      const shape = /^[A-Z0-9]+$/;
      expect(optionalShape('pan', '', shape, 'bad PAN', report)).toBe('');
      expect(calls).toEqual([]);

      expect(optionalShape('pan', 'ABCDE1234F', shape, 'bad PAN', report)).toBe(
        'ABCDE1234F',
      );
      expect(calls).toEqual([]);

      expect(optionalShape('pan', 'bad!', shape, 'bad PAN', report)).toBe(
        'bad!',
      );
      expect(calls).toEqual([['pan', 'bad PAN']]);
    });
  });

  describe('optionalNumeric', () => {
    const shape = /^\d{9,18}$/;
    const message = 'Bank account number must contain 9 to 18 numbers.';
    const row = (
      numericColumns: ParsedRow['numericColumns'] = [],
      value = '001234567890',
    ): ParsedRow => ({
      rowNumber: 2,
      numericColumns,
      values: { bankAccount: value },
    });

    it('treats empty as missing', () => {
      const { calls, report } = reporter();
      expect(
        optionalNumeric('bankAccount', {}, row([], ''), shape, message, report),
      ).toBeNull();
      expect(calls).toEqual([]);
    });

    it.each([
      ['a numeric cell', row(['bankAccount'])],
      ['exponent text', row([], '1.23457E+11')],
    ])('refuses %s because digits may already be lost', (_label, parsed) => {
      const { calls, report } = reporter();
      expect(
        optionalNumeric(
          'bankAccount',
          parsed.values,
          parsed,
          shape,
          message,
          report,
        ),
      ).toBeNull();
      expect(calls).toEqual([
        [
          'bankAccount',
          'Please change this Excel column to Text and enter the number again.',
        ],
      ]);
    });

    it('rejects a value of the wrong shape', () => {
      const { calls, report } = reporter();
      expect(
        optionalNumeric(
          'bankAccount',
          row([], '12345').values,
          row([], '12345'),
          shape,
          message,
          report,
        ),
      ).toBeNull();
      expect(calls).toEqual([['bankAccount', message]]);
    });

    it('accepts and trims a valid value', () => {
      const { calls, report } = reporter();
      const parsed = row([], ' 001234567890 ');
      expect(
        optionalNumeric(
          'bankAccount',
          parsed.values,
          parsed,
          shape,
          message,
          report,
        ),
      ).toBe('001234567890');
      expect(calls).toEqual([]);
    });
  });
});
