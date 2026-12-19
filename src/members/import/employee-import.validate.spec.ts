import type { ParsedRow } from './employee-import.parse';
import type { ImportSnapshot } from './employee-import.snapshot';
import { validateRows, validateRowsDetailed } from './employee-import.validate';

const TODAY = '2026-12-05';

const snapshot = (): ImportSnapshot => ({
  offices: [{ id: 'off-1', name: 'HQ' }],
  skills: [],
  employeeCodes: new Map(),
  phones: new Map(),
  membersById: new Map(),
  memberIdByPhone: new Map(),
  memberIdByCode: new Map(),
});

const row = (
  rowNumber: number,
  mobile: string,
  values: ParsedRow['values'] = {},
): ParsedRow => ({
  rowNumber,
  numericColumns: [],
  values: {
    fullName: `Person ${rowNumber}`,
    mobile,
    dateOfJoining: '01/04/2025',
    ...values,
  },
});

describe('employee import validation', () => {
  it('returns zero counts for no rows', () => {
    expect(validateRows([], snapshot(), TODAY)).toEqual({
      results: [],
      counts: { total: 0, ready: 0, warning: 0, error: 0 },
    });
  });

  it('classifies ready, warning and error rows and counts them', () => {
    const out = validateRows(
      [
        row(2, '9111111111'),
        row(3, '9222222222', { fullName: '12345' }),
        row(4, '9333333333', { office: 'Nowhere' }),
        row(5, '9444444444', { office: 'HQ' }),
      ],
      snapshot(),
      TODAY,
    );
    expect(out.results.map((r) => [r.rowNumber, r.status])).toEqual([
      [2, 'ready'],
      [3, 'warning'],
      [4, 'error'],
      [5, 'ready'],
    ]);
    expect(out.counts).toEqual({ total: 4, ready: 2, warning: 1, error: 1 });
  });

  it('gives an error precedence over a warning on the same row and counts only the error', () => {
    const out = validateRows(
      [
        row(2, '9111111111', {
          fullName: '12345',
          office: 'Nowhere',
        }),
      ],
      snapshot(),
      TODAY,
    );
    expect(out.results[0].status).toBe('error');
    expect(out.results[0].issues.map((i) => [i.column, i.level])).toEqual(
      expect.arrayContaining([
        ['Full name', 'warning'],
        ['Office', 'error'],
      ]),
    );
    expect(out.counts).toEqual({
      total: 1,
      ready: 0,
      warning: 0,
      error: 1,
    });
  });

  it('merges file-level issues into the row and keeps cleaned rows in the detailed result', () => {
    const detailed = validateRowsDetailed(
      [row(2, '9111111111'), row(3, '9111111111')],
      snapshot(),
      TODAY,
    );
    expect(detailed.cleaned.size).toBe(2);
    for (const n of [2, 3]) {
      const result = detailed.output.results.find((r) => r.rowNumber === n)!;
      expect(result.status).toBe('error');
      expect(result.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            column: 'Mobile number',
            message:
              'The same mobile number is entered more than once in this file.',
          }),
        ]),
      );
    }
  });

  it('marks a row whose in-file manager has an error with the Manager error', () => {
    const out = validateRows(
      [
        row(2, '9111111111', { office: 'Nowhere' }),
        row(3, '9222222222', { reportsTo: '9111111111' }),
        row(4, '9333333333', { reportsTo: '9222222222' }),
      ],
      snapshot(),
      TODAY,
    );
    const managerIssue = {
      column: 'Manager',
      level: 'error',
      message:
        "The manager's details have a problem. Please fix that employee's row first, or leave the Manager field empty.",
    };
    expect(
      out.results.find((r) => r.rowNumber === 2)!.issues,
    ).not.toContainEqual(managerIssue);
    expect(out.results.find((r) => r.rowNumber === 3)!.issues).toContainEqual(
      managerIssue,
    );
    expect(out.results.find((r) => r.rowNumber === 4)!.issues).toContainEqual(
      managerIssue,
    );
    expect(out.counts).toEqual({ total: 3, ready: 0, warning: 0, error: 3 });
  });
});
