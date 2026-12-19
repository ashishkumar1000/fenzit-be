import { IMPORT_COLUMNS } from './employee-import.columns';
import type { ParsedRow } from './employee-import.parse';
import type { ImportSnapshot } from './employee-import.snapshot';
import { col } from './employee-import.row-fields';
import { checkRowFields, type RowIssue } from './employee-import.row-rules';

const TODAY = '2026-12-05';

const snapshot = (over: Partial<ImportSnapshot> = {}): ImportSnapshot => ({
  offices: [{ id: 'off-1', name: 'Head Office' }],
  skills: [{ id: 'skill-1', name: 'AC Service' }],
  employeeCodes: new Map(),
  phones: new Map(),
  membersById: new Map(),
  memberIdByPhone: new Map(),
  memberIdByCode: new Map(),
  ...over,
});

function check(
  values: ParsedRow['values'],
  numericColumns: ParsedRow['numericColumns'] = [],
  snapshotOver: Partial<ImportSnapshot> = {},
) {
  const row: ParsedRow = { rowNumber: 2, numericColumns, values };
  return checkRowFields(row, snapshot(snapshotOver), TODAY);
}

const base: ParsedRow['values'] = {
  fullName: 'Asha Rao',
  mobile: '9111111111',
  role: 'Employee',
  office: 'Head Office',
  skills: 'AC Service',
  dateOfJoining: '01/04/2025',
};

const messagesFor = (issues: RowIssue[], column: string) =>
  issues.filter((i) => i.column === column).map((i) => i.message);

describe('checkRowFields (employee import row rules)', () => {
  it('cleans a valid row: trims, defaults role, resolves office/skills, uppercases codes', () => {
    const { clean, issues } = check({
      ...base,
      fullName: '  Asha Rao ',
      role: '',
      office: 'head office',
      skills: 'ac service',
      pan: 'abcde1234f',
      ifsc: 'hdfc0001234',
      bankAccount: '001234567890',
      uan: '100123456789',
      esiNumber: '1234567890',
      designation: '  ',
    });
    expect(issues).toEqual([]);
    expect(clean).toMatchObject({
      rowNumber: 2,
      fullName: 'Asha Rao',
      mobile: '9111111111',
      role: 'employee',
      officeId: 'off-1',
      skillIds: ['skill-1'],
      pan: 'ABCDE1234F',
      ifsc: 'HDFC0001234',
      bankAccount: '001234567890',
      uan: '100123456789',
      esiNumber: '1234567890',
      designation: null,
      employeeCode: null,
      joinDate: '2025-04-01',
    });
  });

  describe('full name', () => {
    it('requires a name', () => {
      const { issues } = check({ ...base, fullName: '  ' });
      expect(messagesFor(issues, 'Full name')).toEqual([
        "Please enter the employee's full name.",
      ]);
    });

    it('caps the name at 80 characters', () => {
      expect(check({ ...base, fullName: 'a'.repeat(80) }).issues).toEqual([]);
      const { issues } = check({ ...base, fullName: 'a'.repeat(81) });
      expect(messagesFor(issues, 'Full name')).toEqual([
        "The employee's name cannot be longer than 80 characters.",
      ]);
    });

    it.each(['12345', 'A'])(
      'warns (but accepts) a name that does not look like a full name: %j',
      (name) => {
        const { issues } = check({ ...base, fullName: name });
        expect(issues).toEqual([
          {
            column: 'Full name',
            level: 'warning',
            message:
              'This name does not look correct. Please check and enter the full name.',
          },
        ]);
      },
    );
  });

  describe('mobile', () => {
    it('requires a mobile number', () => {
      const { issues, clean } = check({ ...base, mobile: '' });
      expect(clean.mobile).toBeNull();
      expect(messagesFor(issues, 'Mobile number')).toEqual([
        "Please enter the employee's mobile number.",
      ]);
    });

    it('refuses exponent text because the digits were lost', () => {
      const { issues, clean } = check({ ...base, mobile: '9.87654E+09' });
      expect(clean.mobile).toBeNull();
      expect(messagesFor(issues, 'Mobile number')).toEqual([
        'Please change this Excel column to Text and enter the number again.',
      ]);
    });

    it('rejects a number that is not a valid Indian mobile', () => {
      const { issues, clean } = check({ ...base, mobile: '5876543210' });
      expect(clean.mobile).toBeNull();
      expect(messagesFor(issues, 'Mobile number')).toEqual([
        'Enter a 10-digit mobile number starting with 6, 7, 8 or 9.',
      ]);
    });

    it('reports a snapshot phone conflict', () => {
      const { issues } = check(base, [], {
        phones: new Map([
          [
            '9111111111',
            {
              inThisCompany: {
                status: 'active',
                role: 'employee',
                userId: 'u1',
              },
              liveElsewhere: false,
              blocked: null,
            },
          ],
        ]),
      });
      expect(messagesFor(issues, 'Mobile number')).toEqual([
        'This mobile number is already used by someone in your company.',
      ]);
    });
  });

  it('rejects an unknown role with a suggestion', () => {
    const { issues } = check({ ...base, role: 'Admn' });
    expect(messagesFor(issues, 'Access type')).toEqual([
      '"Admn" is not a valid role. Did you mean "Admin"?',
    ]);
  });

  it('rejects an office not in the company, suggesting a close name', () => {
    const { issues, clean } = check({ ...base, office: 'Head Offic' });
    expect(clean.officeId).toBeNull();
    expect(messagesFor(issues, 'Office')).toEqual([
      '"Head Offic" is not listed as a company office. Did you mean "Head Office"?',
    ]);
  });

  it('caps the employee code at 50 characters', () => {
    expect(check({ ...base, employeeCode: 'E'.repeat(50) }).issues).toEqual([]);
    const { issues } = check({ ...base, employeeCode: 'E'.repeat(51) });
    expect(messagesFor(issues, 'Employee ID')).toEqual([
      'Employee ID cannot be longer than 50 characters.',
    ]);
  });

  it.each([
    ['Job title', 100],
    ['Department', 100],
    ["Father's name", 100],
    ["Mother's name", 100],
    ["Spouse's name", 100],
    ['PF account number', 50],
    ['Bank name', 100],
  ] as const)('caps %s at %i characters', (label, max) => {
    const key = {
      'Job title': 'designation',
      Department: 'department',
      "Father's name": 'fathersName',
      "Mother's name": 'mothersName',
      "Spouse's name": 'spousesName',
      'PF account number': 'pfAccount',
      'Bank name': 'bankName',
    }[label] as keyof ParsedRow['values'];

    expect(check({ ...base, [key]: 'x'.repeat(max) }).issues).toEqual([]);
    const { issues } = check({ ...base, [key]: 'x'.repeat(max + 1) });
    expect(messagesFor(issues, label)).toEqual([
      `${label} cannot be longer than ${max} characters.`,
    ]);
  });

  it.each([
    ['employeeCode', '12345', 'Employee ID'],
    ['reportsTo', '12345', 'Manager'],
    ['pan', 'ABCDE1234F', 'PAN number'],
    ['pfAccount', '12345', 'PF account number'],
  ] as const)(
    'rejects %s when it was a numeric cell (leading zeros may be lost)',
    (key, value, label) => {
      const { issues } = check({ ...base, [key]: value }, [key]);
      expect(messagesFor(issues, label)).toEqual([
        'Please change this Excel column to Text and enter the value again.',
      ]);
    },
  );

  it('rejects a joining date not after the date of birth', () => {
    const { issues } = check({
      ...base,
      dateOfBirth: '01/04/2000',
      dateOfJoining: '01/04/2000',
    });
    expect(messagesFor(issues, 'Joining date (DD/MM/YYYY)')).toEqual([
      "Joining date must be after the employee's date of birth.",
    ]);
  });

  it('rejects a leading formula symbol on every non-mobile, non-date column', () => {
    const columns = IMPORT_COLUMNS.filter(
      (c) => c.key !== 'mobile' && c.kind !== 'date',
    );
    for (const column of columns) {
      for (const symbol of ['=', '+', '-', '@']) {
        const { issues } = check({ ...base, [column.key]: `${symbol}Bad` });
        expect(issues).toContainEqual({
          column: col(column.key),
          level: 'error',
          message: `${col(column.key)} cannot start with these symbols: =, +, - or @.`,
        });
      }
    }
  });

  it.each(['\t=1', '\r@cmd', '\n-1', ' +1'])(
    'still rejects formula text after leading whitespace %j',
    (value) => {
      const { issues } = check({ ...base, designation: value });
      expect(messagesFor(issues, 'Job title')).toContain(
        'Job title cannot start with these symbols: =, +, - or @.',
      );
    },
  );

  it('allows a +91 manager mobile in Reports to (it is a phone, not a formula)', () => {
    const { issues } = check({ ...base, reportsTo: '+91 90000 00001' }, [], {
      membersById: new Map([
        ['adm-1', { status: 'active', role: 'company_admin', disabled: false }],
      ]),
      memberIdByPhone: new Map([['9000000001', 'adm-1']]),
    });
    expect(issues).toEqual([]);
  });

  it('still rejects a formula-looking Reports to value that is not a mobile', () => {
    const { issues } = check({ ...base, reportsTo: '=HYPERLINK("x")' });
    expect(messagesFor(issues, 'Manager')).toEqual([
      'Manager cannot start with these symbols: =, +, - or @.',
    ]);
  });

  it('rejects invalid PAN and IFSC formats', () => {
    const { issues } = check({ ...base, pan: 'BAD', ifsc: 'ZZ' });
    expect(messagesFor(issues, 'PAN number')).toEqual([
      'Enter PAN in the correct format: 5 letters, 4 numbers and 1 letter. Example: ABCDE1234F.',
    ]);
    expect(messagesFor(issues, 'IFSC code')).toEqual([
      'Enter a valid IFSC code. Example: HDFC0001234.',
    ]);
  });
});
