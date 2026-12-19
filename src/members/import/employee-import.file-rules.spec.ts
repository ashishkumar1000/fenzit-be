import type { ParsedRow } from './employee-import.parse';
import type { ImportSnapshot } from './employee-import.snapshot';
import type { CleanRow, RowIssue } from './employee-import.row-rules';
import { checkFileRules } from './employee-import.file-rules';

const snapshot = (over: Partial<ImportSnapshot> = {}): ImportSnapshot => ({
  offices: [],
  skills: [],
  employeeCodes: new Map(),
  phones: new Map(),
  membersById: new Map(),
  memberIdByPhone: new Map(),
  memberIdByCode: new Map(),
  ...over,
});

const cleanRow = (
  rowNumber: number,
  over: Partial<CleanRow> = {},
): CleanRow => ({
  rowNumber,
  fullName: `Person ${rowNumber}`,
  mobile: `90000000${String(rowNumber).padStart(2, '0')}`,
  role: 'employee',
  officeId: null,
  skillIds: [],
  reportsToRaw: '',
  employeeCode: null,
  designation: null,
  department: null,
  joinDate: null,
  dateOfBirth: null,
  fathersName: null,
  mothersName: null,
  spousesName: null,
  pan: null,
  uan: null,
  esiNumber: null,
  pfAccount: null,
  bankAccount: null,
  ifsc: null,
  bankName: null,
  ...over,
});

function run(rows: CleanRow[], snap = snapshot(), parsed?: ParsedRow[]) {
  const cleaned = new Map(rows.map((r) => [r.rowNumber, r]));
  const parsedRows =
    parsed ??
    rows.map((r) => ({
      rowNumber: r.rowNumber,
      values: {},
      numericColumns: [] as ParsedRow['numericColumns'],
    }));
  return checkFileRules(parsedRows, cleaned, snap);
}

const issuesFor = (out: Map<number, RowIssue[]>, n: number) => out.get(n) ?? [];

const DUP_MOBILE =
  'The same mobile number is entered more than once in this file.';
const DUP_CODE_IN_FILE =
  'This employee ID is entered more than once in the file.';
const CODE_TAKEN =
  'This employee ID is already being used by another employee in your company.';
const NAME_WARNING =
  'Another employee has the same name but a different mobile number. Please check both entries.';
const BANK_WARNING =
  'The same bank account number is entered for another employee in this file. Please check it.';

describe('checkFileRules (employee import file-level rules)', () => {
  it('returns no issues for distinct clean rows', () => {
    expect(run([cleanRow(2), cleanRow(3)]).size).toBe(0);
  });

  it('ignores parsed rows that have no cleaned entry', () => {
    const out = run([cleanRow(2, { mobile: '9000000002' })], snapshot(), [
      { rowNumber: 2, values: {}, numericColumns: [] },
      { rowNumber: 3, values: {}, numericColumns: [] },
    ]);
    expect(out.size).toBe(0);
  });

  describe('duplicate mobiles', () => {
    it('flags every row sharing a mobile number', () => {
      const out = run([
        cleanRow(2, { mobile: '9111111111' }),
        cleanRow(3, { mobile: '9111111111' }),
        cleanRow(4),
      ]);
      for (const n of [2, 3]) {
        expect(issuesFor(out, n)).toEqual([
          { column: 'Mobile number', level: 'error', message: DUP_MOBILE },
        ]);
      }
      expect(issuesFor(out, 4)).toEqual([]);
    });

    it('does not flag rows with no mobile', () => {
      const out = run([
        cleanRow(2, { mobile: null }),
        cleanRow(3, { mobile: null }),
      ]);
      expect(out.size).toBe(0);
    });
  });

  describe('employee codes', () => {
    it('flags an in-file duplicate code on both rows', () => {
      const out = run([
        cleanRow(2, { employeeCode: 'EMP-1' }),
        cleanRow(3, { employeeCode: 'EMP-1' }),
      ]);
      for (const n of [2, 3]) {
        expect(issuesFor(out, n)).toEqual([
          { column: 'Employee ID', level: 'error', message: DUP_CODE_IN_FILE },
        ]);
      }
    });

    it('flags a code already used by another employee in the company', () => {
      const out = run(
        [cleanRow(2, { employeeCode: 'EMP-1' })],
        snapshot({
          employeeCodes: new Map([
            ['EMP-1', { userId: 'u1', status: 'active' }],
          ]),
        }),
      );
      expect(issuesFor(out, 2)).toEqual([
        { column: 'Employee ID', level: 'error', message: CODE_TAKEN },
      ]);
    });

    it('allows the code of a removed member when the same mobile is re-activated', () => {
      const out = run(
        [cleanRow(2, { mobile: '9111111111', employeeCode: 'EMP-1' })],
        snapshot({
          employeeCodes: new Map([
            ['EMP-1', { userId: 'u1', status: 'removed' }],
          ]),
          phones: new Map([
            [
              '9111111111',
              {
                inThisCompany: {
                  status: 'removed',
                  role: 'employee',
                  userId: 'u1',
                },
                liveElsewhere: false,
                blocked: null,
              },
            ],
          ]),
        }),
      );
      expect(issuesFor(out, 2).filter((i) => i.level === 'error')).toEqual([]);
    });

    it('still flags a removed member code when the mobile belongs to someone else', () => {
      const out = run(
        [cleanRow(2, { mobile: '9111111112', employeeCode: 'EMP-1' })],
        snapshot({
          employeeCodes: new Map([
            ['EMP-1', { userId: 'u1', status: 'removed' }],
          ]),
        }),
      );
      expect(issuesFor(out, 2)[0].level).toBe('error');
    });
  });

  describe('re-activation of a removed member', () => {
    const removedSnap = snapshot({
      employeeCodes: new Map([['EMP-1', { userId: 'u1', status: 'removed' }]]),
      phones: new Map([
        [
          '9111111111',
          {
            inThisCompany: {
              status: 'removed',
              role: 'employee',
              userId: 'u1',
            },
            liveElsewhere: false,
            blocked: null,
          },
        ],
      ]),
    });

    it('warns that the previous employee ID will be kept when a different one is entered', () => {
      const out = run(
        [cleanRow(2, { mobile: '9111111111', employeeCode: 'EMP-2' })],
        removedSnap,
      );
      expect(issuesFor(out, 2)).toEqual([
        {
          column: 'Mobile number',
          level: 'warning',
          message:
            'This employee was removed earlier. They will be added again using their previous employee ID.',
        },
        {
          column: 'Employee ID',
          level: 'warning',
          message: 'The previous employee ID EMP-1 will be kept.',
        },
      ]);
    });

    it('adds only the re-activation warning when the same code is entered', () => {
      const out = run(
        [cleanRow(2, { mobile: '9111111111', employeeCode: 'EMP-1' })],
        removedSnap,
      );
      expect(issuesFor(out, 2)).toHaveLength(1);
      expect(issuesFor(out, 2)[0].column).toBe('Mobile number');
    });

    it('adds only the re-activation warning when no code is entered', () => {
      const out = run([cleanRow(2, { mobile: '9111111111' })], removedSnap);
      expect(issuesFor(out, 2)).toHaveLength(1);
      expect(issuesFor(out, 2)[0].message).toContain('was removed earlier');
    });

    it('does not warn for an active or invited member', () => {
      for (const status of ['active', 'invited'] as const) {
        const out = run(
          [cleanRow(2, { mobile: '9111111111' })],
          snapshot({
            phones: new Map([
              [
                '9111111111',
                {
                  inThisCompany: { status, role: 'employee', userId: 'u1' },
                  liveElsewhere: false,
                  blocked: null,
                },
              ],
            ]),
          }),
        );
        expect(out.size).toBe(0);
      }
    });
  });

  it('warns when the same name appears with two different mobiles', () => {
    const out = run([
      cleanRow(2, { fullName: 'Asha Rao', mobile: '9000000002' }),
      cleanRow(3, { fullName: 'asha rao', mobile: '9000000003' }),
    ]);
    for (const n of [2, 3]) {
      expect(issuesFor(out, n)).toEqual([
        { column: 'Full name', level: 'warning', message: NAME_WARNING },
      ]);
    }
  });

  it('does not warn for the same name with the same mobile or a blank name', () => {
    const out = run([
      cleanRow(2, { fullName: 'Asha Rao', mobile: '9000000002' }),
      cleanRow(3, { fullName: 'Asha Rao', mobile: '9000000002' }),
      cleanRow(4, { fullName: '', mobile: '9000000004' }),
      cleanRow(5, { fullName: '', mobile: '9000000005' }),
    ]);
    const nameWarnings = [...out.values()]
      .flat()
      .filter((i) => i.column === 'Full name');
    expect(nameWarnings).toEqual([]);
    // The shared mobile is still caught by the duplicate-mobile rule.
    expect(issuesFor(out, 2).map((i) => i.column)).toEqual(['Mobile number']);
    expect(issuesFor(out, 4)).toEqual([]);
    expect(issuesFor(out, 5)).toEqual([]);
  });

  it('warns on every row sharing a bank account number, never on a unique one', () => {
    const out = run([
      cleanRow(2, { bankAccount: '001234567890' }),
      cleanRow(3, { bankAccount: '001234567890' }),
      cleanRow(4, { bankAccount: null }),
      cleanRow(5, { bankAccount: null }),
      cleanRow(6, { bankAccount: '999999999999' }),
    ]);
    for (const n of [2, 3]) {
      expect(issuesFor(out, n)).toEqual([
        {
          column: 'Bank account number',
          level: 'warning',
          message: BANK_WARNING,
        },
      ]);
    }
    expect(issuesFor(out, 4)).toEqual([]);
    // A lone employee bank account is not shared with anyone in the file.
    expect(issuesFor(out, 6)).toEqual([]);
  });
});
