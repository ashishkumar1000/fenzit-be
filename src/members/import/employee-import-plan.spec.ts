import type { CleanRow, RowIssue } from './employee-import.row-rules';
import type { ImportSnapshot } from './employee-import.snapshot';
import type { ValidationOutput } from './employee-import.validate';
import {
  buildPlan,
  ISSUE_MAX_CHARS,
  NOT_IMPORTED,
  importOrder,
  type PendingRow,
} from './employee-import-plan';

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

const issue = (level: RowIssue['level'], message: string): RowIssue => ({
  column: 'Mobile number',
  level,
  message,
});

function outputFor(
  rows: {
    rowNumber: number;
    status: 'ready' | 'warning' | 'error';
    issues?: RowIssue[];
  }[],
): ValidationOutput {
  const results = rows.map((r) => ({
    rowNumber: r.rowNumber,
    status: r.status,
    issues: r.issues ?? [],
  }));
  return {
    results,
    counts: {
      total: results.length,
      ready: results.filter((r) => r.status === 'ready').length,
      warning: results.filter((r) => r.status === 'warning').length,
      error: results.filter((r) => r.status === 'error').length,
    },
  };
}

const pendingRow = (
  rowNumber: number,
  parentRowNumber: number | null = null,
): PendingRow => ({
  rowNumber,
  clean: cleanRow(rowNumber),
  parentRowNumber,
  existingManagerUserId: null,
});

describe('employee import plan', () => {
  describe('buildPlan', () => {
    it('keeps ready and warning rows pending with their manager reference resolved', () => {
      const rows = [
        cleanRow(2, { reportsToRaw: '' }),
        cleanRow(3, { reportsToRaw: '9000000002', employeeCode: 'EMP-3' }),
        cleanRow(4, { reportsToRaw: 'emp-3' }),
        cleanRow(5, { reportsToRaw: '9111111111' }),
        cleanRow(6, { reportsToRaw: 'EXT-1' }),
      ];
      const cleaned = new Map(rows.map((r) => [r.rowNumber, r]));
      const snap = snapshot({
        memberIdByPhone: new Map([['9111111111', 'existing-phone']]),
        memberIdByCode: new Map([['EXT-1', 'existing-code']]),
      });
      const plan = buildPlan(
        outputFor([
          { rowNumber: 2, status: 'ready' },
          { rowNumber: 3, status: 'ready' },
          { rowNumber: 4, status: 'warning' },
          { rowNumber: 5, status: 'warning' },
          { rowNumber: 6, status: 'ready' },
        ]),
        cleaned,
        snap,
      );

      expect(plan.planned).toEqual([
        { rowNumber: 2, name: 'Person 2', status: 'pending', issue: null },
        { rowNumber: 3, name: 'Person 3', status: 'pending', issue: null },
        { rowNumber: 4, name: 'Person 4', status: 'pending', issue: null },
        { rowNumber: 5, name: 'Person 5', status: 'pending', issue: null },
        { rowNumber: 6, name: 'Person 6', status: 'pending', issue: null },
      ]);
      expect(
        plan.pending.map((p) => [
          p.rowNumber,
          p.parentRowNumber,
          p.existingManagerUserId,
        ]),
      ).toEqual([
        [2, null, null],
        [3, 2, null],
        [4, 3, null],
        [5, null, 'existing-phone'],
        [6, null, 'existing-code'],
      ]);
    });

    it('skips error rows with their error messages joined and warnings left out', () => {
      const rows = [cleanRow(2), cleanRow(3), cleanRow(4), cleanRow(5)];
      const cleaned = new Map(rows.map((r) => [r.rowNumber, r]));
      const plan = buildPlan(
        outputFor([
          {
            rowNumber: 2,
            status: 'error',
            issues: [
              issue('error', 'First error.'),
              issue('warning', 'Ignored.'),
              issue('error', 'Second error.'),
            ],
          },
          {
            rowNumber: 3,
            status: 'error',
            issues: [issue('warning', 'Only a warning.')],
          },
          {
            rowNumber: 4,
            status: 'error',
            issues: [issue('error', 'x'.repeat(ISSUE_MAX_CHARS + 50))],
          },
          { rowNumber: 5, status: 'ready' },
        ]),
        cleaned,
        snapshot(),
      );

      expect(plan.planned.map((p) => [p.rowNumber, p.status, p.issue])).toEqual(
        [
          [2, 'skipped', 'First error. Second error.'],
          [3, 'skipped', NOT_IMPORTED],
          [4, 'skipped', 'x'.repeat(ISSUE_MAX_CHARS)],
          [5, 'pending', null],
        ],
      );
      expect(plan.pending.map((p) => p.rowNumber)).toEqual([5]);
    });

    it('skips results that have no cleaned row', () => {
      const plan = buildPlan(
        outputFor([{ rowNumber: 2, status: 'ready' }]),
        new Map(),
        snapshot(),
      );
      expect(plan).toEqual({ planned: [], pending: [] });
    });
  });

  describe('importOrder', () => {
    it('puts an in-file manager before the employee who reports to them', () => {
      const child = pendingRow(2, 3);
      const manager = pendingRow(3, null);
      expect(importOrder([child, manager]).map((r) => r.rowNumber)).toEqual([
        3, 2,
      ]);
    });

    it('orders a chain of three managers first, ties by row number', () => {
      const rows = [
        pendingRow(2, 3),
        pendingRow(3, 4),
        pendingRow(5, null),
        pendingRow(4, null),
        pendingRow(6, null),
      ];
      expect(importOrder(rows).map((r) => r.rowNumber)).toEqual([
        4, 3, 2, 5, 6,
      ]);
    });

    it('treats a manager row number outside the file as already done', () => {
      const rows = [pendingRow(2, 99), pendingRow(3, 2)];
      expect(importOrder(rows).map((r) => r.rowNumber)).toEqual([2, 3]);
    });

    it('appends the leftover rows of a cycle instead of looping forever', () => {
      const rows = [pendingRow(2, 3), pendingRow(3, 2)];
      expect(importOrder(rows).map((r) => r.rowNumber)).toEqual([2, 3]);
    });

    it('handles zero and one rows and does not mutate the input', () => {
      expect(importOrder([])).toEqual([]);
      const only = pendingRow(7);
      const input = [only];
      expect(importOrder(input)).toEqual([only]);
      expect(input).toEqual([only]);
    });
  });
});
