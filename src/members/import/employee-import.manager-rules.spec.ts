import type { ImportSnapshot } from './employee-import.snapshot';
import type { CleanRow, RowIssue } from './employee-import.row-rules';
import {
  managerMaps,
  managerRowErrors,
  managers,
  resolveManager,
} from './employee-import.manager-rules';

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
  mobile: `900000${String(rowNumber).padStart(4, '0')}`,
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

const activeMember = {
  status: 'active',
  role: 'company_admin',
  disabled: false,
};

function run(rows: CleanRow[], snap = snapshot()) {
  const issues = new Map<number, RowIssue[]>();
  managers(rows, snap, (rowNumber, issue) => {
    issues.set(rowNumber, [...(issues.get(rowNumber) ?? []), issue]);
  });
  return issues;
}

const managerMessages = (issues: Map<number, RowIssue[]>, n: number) =>
  (issues.get(n) ?? [])
    .filter((i) => i.column === 'Manager')
    .map((i) => i.message);

describe('employee import manager rules', () => {
  describe('managers', () => {
    it('accepts a blank manager', () => {
      expect(run([cleanRow(2)]).size).toBe(0);
    });

    it('accepts an existing active or invited manager by phone or code', () => {
      const snap = snapshot({
        membersById: new Map([
          ['u1', activeMember],
          ['u2', { ...activeMember, status: 'invited' }],
        ]),
        memberIdByPhone: new Map([['9000000001', 'u1']]),
        memberIdByCode: new Map([['EMP-2', 'u2']]),
      });
      const out = run(
        [
          cleanRow(2, { reportsToRaw: '9000000001' }),
          cleanRow(3, { reportsToRaw: 'emp-2' }),
        ],
        snap,
      );
      expect(out.size).toBe(0);
    });

    it('refuses an unknown manager reference', () => {
      const out = run([cleanRow(2, { reportsToRaw: '9222222222' })]);
      expect(managerMessages(out, 2)).toEqual([
        'We could not find this manager. Enter the mobile number or employee ID of an existing employee, or someone in this file.',
      ]);
    });

    it.each([
      ['a disabled manager', { ...activeMember, disabled: true }],
      ['a removed manager', { ...activeMember, status: 'removed' }],
    ])('refuses %s', (_label, member) => {
      const out = run(
        [cleanRow(2, { reportsToRaw: '9000000001' })],
        snapshot({
          membersById: new Map([['u1', member]]),
          memberIdByPhone: new Map([['9000000001', 'u1']]),
        }),
      );
      expect(managerMessages(out, 2)).toEqual([
        'This manager is no longer an active employee of your company.',
      ]);
    });

    it('refuses a manager user id that is missing from the company members', () => {
      const out = run(
        [cleanRow(2, { reportsToRaw: '9000000001' })],
        snapshot({
          memberIdByPhone: new Map([['9000000001', 'ghost']]),
        }),
      );
      expect(managerMessages(out, 2)).toEqual([
        'This manager is no longer an active employee of your company.',
      ]);
    });

    it('refuses reporting to self once, without adding a second loop error', () => {
      const out = run([cleanRow(2, { reportsToRaw: '9000000002' })]);
      expect(managerMessages(out, 2)).toEqual([
        'An employee cannot be their own manager.',
      ]);
    });

    it('accepts an in-file manager matched by phone or code, any case', () => {
      const out = run([
        cleanRow(2, { reportsToRaw: '+91 9000000003' }),
        cleanRow(3),
        cleanRow(4, { reportsToRaw: 'emp-5' }),
        cleanRow(5, { employeeCode: 'EMP-5' }),
      ]);
      expect(out.size).toBe(0);
    });

    it('flags every row in a reporting loop, but not a row that only leads into it', () => {
      const out = run([
        cleanRow(2, { reportsToRaw: '9000000003' }),
        cleanRow(3, { reportsToRaw: '9000000002' }),
        cleanRow(4, { reportsToRaw: '9000000002' }),
      ]);
      const loopMessage =
        'The manager details are incorrect. Please check that employees do not report to each other in a way that creates a loop.';
      expect(managerMessages(out, 2)).toEqual([loopMessage]);
      expect(managerMessages(out, 3)).toEqual([loopMessage]);
      expect(managerMessages(out, 4)).toEqual([]);
    });

    it('stops an in-file chain before an existing manager (existing depth is checked at save)', () => {
      const out = run(
        [
          cleanRow(2, { reportsToRaw: '9000000001' }),
          cleanRow(3, { reportsToRaw: '9000000002' }),
        ],
        snapshot({
          membersById: new Map([['u1', activeMember]]),
          memberIdByPhone: new Map([['9000000001', 'u1']]),
        }),
      );
      expect(out.size).toBe(0);
    });

    it('refuses an in-file reporting chain deeper than 20 levels', () => {
      const rows = Array.from({ length: 21 }, (_, i) => {
        const n = i + 2;
        return cleanRow(n, {
          reportsToRaw:
            n === 2 ? '' : `900000${String(n - 1).padStart(4, '0')}`,
        });
      });
      const out = run(rows);
      const depthMessage =
        'This reporting structure cannot have more than 20 levels.';
      expect(managerMessages(out, 2)).toEqual([]);
      expect(managerMessages(out, 21)).toEqual([]);
      expect(managerMessages(out, 22)).toEqual([depthMessage]);
    });

    it('uses the first row when two rows share a mobile or code', () => {
      const out = run([
        cleanRow(2, { mobile: '9111111111', employeeCode: 'EMP-1' }),
        cleanRow(3, {
          mobile: '9111111111',
          employeeCode: 'EMP-1',
          reportsToRaw: 'EMP-1',
        }),
      ]);
      expect(out.size).toBe(0);
    });
  });

  describe('resolveManager', () => {
    const rows = [
      cleanRow(2, { mobile: '9111111111', employeeCode: 'EMP-1' }),
      cleanRow(3, { mobile: '9222222222', employeeCode: '123456789012' }),
    ];
    const maps = managerMaps(rows);
    const snap = snapshot({
      memberIdByPhone: new Map([['9000000001', 'u1']]),
      memberIdByCode: new Map([['EXT-1', 'u2']]),
    });

    it('resolves an in-file row by phone or code (case-insensitive)', () => {
      expect(
        resolveManager('+91 91111 11111', maps.byPhone, maps.byCode, snap),
      ).toEqual({
        row: rows[0],
        existingId: undefined,
      });
      expect(resolveManager('emp-1', maps.byPhone, maps.byCode, snap)).toEqual({
        row: rows[0],
        existingId: undefined,
      });
    });

    it('falls back to an existing member by phone, code, or numeric-looking code', () => {
      expect(
        resolveManager('9000000001', maps.byPhone, maps.byCode, snap),
      ).toEqual({
        row: undefined,
        existingId: 'u1',
      });
      expect(resolveManager('ext-1', maps.byPhone, maps.byCode, snap)).toEqual({
        row: undefined,
        existingId: 'u2',
      });
      expect(
        resolveManager('123456789012', maps.byPhone, maps.byCode, snap),
      ).toEqual({
        row: rows[1],
        existingId: undefined,
      });
    });

    it('returns no match for an unknown reference', () => {
      expect(
        resolveManager('9876543210', maps.byPhone, maps.byCode, snap),
      ).toEqual({
        row: undefined,
        existingId: undefined,
      });
    });
  });

  it('managerMaps skips missing keys and keeps the first duplicate', () => {
    const first = cleanRow(2, { mobile: '9111111111', employeeCode: 'emp-1' });
    const second = cleanRow(3, { mobile: '9111111111', employeeCode: 'EMP-1' });
    const blank = cleanRow(4, { mobile: null, employeeCode: null });
    const maps = managerMaps([first, second, blank]);
    expect(maps.byPhone.get('9111111111')).toBe(first);
    expect(maps.byCode.get('EMP-1')).toBe(first);
    expect(maps.byPhone.size).toBe(1);
    expect(maps.byCode.size).toBe(1);
  });

  describe('managerRowErrors', () => {
    it('repeats until stable so a whole chain below a bad row is flagged', () => {
      const rows = [
        cleanRow(2, { reportsToRaw: '' }),
        cleanRow(3, { reportsToRaw: '9000000002' }),
        cleanRow(4, { reportsToRaw: '9000000003' }),
      ];
      const flagged = managerRowErrors(rows, snapshot(), (n) => n === 2);
      expect(flagged).toEqual([3, 4]);
    });

    it('ignores blank or self references and rows already in error', () => {
      const rows = [
        cleanRow(2, { reportsToRaw: '' }),
        cleanRow(3, { reportsToRaw: '9000000003' }),
        cleanRow(4, { reportsToRaw: '9000000002' }),
      ];
      const flagged = managerRowErrors(
        rows,
        snapshot(),
        (n) => n === 2 || n === 4,
      );
      expect(flagged).toEqual([]);
    });
  });
});
