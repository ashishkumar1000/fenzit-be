jest.mock('../../auth/invite-core', () => ({
  inviteInTx: jest.fn().mockResolvedValue({
    membershipUserId: 'new-user',
    employeeCode: 'EMP-9',
    wasReactivated: false,
  }),
}));
jest.mock('../../common/members/audit-rows', () => ({
  insertAuditRows: jest.fn().mockResolvedValue(undefined),
}));

import type { PoolClient } from 'pg';
import { inviteInTx } from '../../auth/invite-core';
import type { EnrolmentsService } from '../../attendance/enrolments.service';
import { Role } from '../../common/enums/role.enum';
import type { RequestUser } from '../../common/interfaces/request-user.interface';
import type { ImportSnapshot } from './employee-import.snapshot';
import type { ParsedRow } from './employee-import.parse';
import { validateRowsDetailed } from './employee-import.validate';
import { writeImportRowInTx } from './employee-import-row-write';
import type { CleanRow } from './employee-import.row-rules';

/**
 * Plan 28-20 §3: the import accepts a manager and an office for Admin and
 * Viewer rows under the employee rules. The file rules are pure; the commit
 * is checked at the invite/enrol boundary.
 */
const TODAY = '2026-12-05';

const snapshot = (): ImportSnapshot => ({
  offices: [{ id: 'off-1', name: 'HQ' }],
  skills: [],
  employeeCodes: new Map(),
  phones: new Map(),
  membersById: new Map([
    ['adm-1', { status: 'active', role: 'company_admin', disabled: false }],
    ['adm-off', { status: 'active', role: 'company_admin', disabled: true }],
    ['gone', { status: 'removed', role: 'company_admin', disabled: false }],
  ]),
  memberIdByPhone: new Map([
    ['9000000001', 'adm-1'],
    ['9000000002', 'adm-off'],
    ['9000000003', 'gone'],
  ]),
  memberIdByCode: new Map([['EMP-1', 'adm-1']]),
});

const prow = (
  n: number,
  mobile: string,
  values: ParsedRow['values'],
): ParsedRow => ({
  rowNumber: n,
  numericColumns: [],
  values: {
    fullName: `Person ${n}`,
    mobile,
    dateOfJoining: '01/04/2025',
    ...values,
  },
});

const check = (rows: ParsedRow[]) =>
  validateRowsDetailed(rows, snapshot(), TODAY);
const statusOf = (r: ReturnType<typeof check>, n: number) =>
  r.output.results.find((x) => x.rowNumber === n)!;

describe.each([
  ['Admin', Role.COMPANY_ADMIN],
  ['Viewer', Role.VIEWER],
])('import row with access type %s', (label, role) => {
  it('is ready with an existing admin manager (by mobile) and an office', () => {
    const r = check([
      prow(2, '9111111111', {
        role: label,
        reportsTo: '9000000001',
        office: 'HQ',
      }),
    ]);
    expect(statusOf(r, 2).status).toBe('ready');
    expect(r.cleaned.get(2)).toMatchObject({
      role,
      officeId: 'off-1',
      reportsToRaw: '9000000001',
    });
  });

  it('accepts the manager by employee ID, any case', () => {
    expect(
      statusOf(
        check([prow(2, '9111111111', { role: label, reportsTo: 'emp-1' })]),
        2,
      ).status,
    ).toBe('ready');
  });

  it('accepts a manager who is another row of the file', () => {
    const r = check([
      prow(2, '9111111111', { role: label, reportsTo: '9111111112' }),
      prow(3, '9111111112', { role: 'Admin' }),
    ]);
    expect(statusOf(r, 2).status).toBe('ready');
    expect(statusOf(r, 3).status).toBe('ready');
  });

  it.each([
    ['a disabled manager', '9000000002'],
    ['a removed manager', '9000000003'],
  ])('refuses %s with a Manager error', (_n, ref) => {
    const res = statusOf(
      check([prow(2, '9111111111', { role: label, reportsTo: ref })]),
      2,
    );
    expect(res.status).toBe('error');
    expect(res.issues.some((i) => i.column === 'Manager')).toBe(true);
  });

  it('refuses an unknown manager', () => {
    expect(
      statusOf(
        check([
          prow(2, '9111111111', { role: label, reportsTo: '9222222222' }),
        ]),
        2,
      ).status,
    ).toBe('error');
  });

  it('refuses reporting to themself', () => {
    expect(
      statusOf(
        check([
          prow(2, '9111111111', { role: label, reportsTo: '9111111111' }),
        ]),
        2,
      ).status,
    ).toBe('error');
  });

  it('refuses an office that is not in the company', () => {
    const res = statusOf(
      check([prow(2, '9111111111', { role: label, office: 'Nowhere' })]),
      2,
    );
    expect(res.status).toBe('error');
    expect(res.issues.some((i) => i.column === 'Office')).toBe(true);
  });

  it('refuses a loop with another admin row', () => {
    const r = check([
      prow(2, '9111111111', { role: label, reportsTo: '9111111112' }),
      prow(3, '9111111112', { role: 'Admin', reportsTo: '9111111111' }),
    ]);
    expect(statusOf(r, 2).status).toBe('error');
    expect(statusOf(r, 3).status).toBe('error');
  });
});

describe('import commit for an admin/viewer row', () => {
  const caller: RequestUser = {
    userId: 'owner',
    tenantId: 't1',
    role: Role.COMPANY_ADMIN,
    isOwner: true,
    platformAdmin: false,
    rawJwt: 'j',
  };
  const clean = (
    role: CleanRow['role'],
    over: Partial<CleanRow> = {},
  ): CleanRow => ({
    rowNumber: 2,
    fullName: 'Asha',
    mobile: '9111111111',
    role,
    officeId: 'off-1',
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
  const tx = {
    query: jest.fn().mockResolvedValue({ rows: [] }),
  } as unknown as PoolClient;
  const enrolInTx = jest.fn().mockResolvedValue(undefined);
  const enrolments = { enrolInTx } as unknown as EnrolmentsService;

  beforeEach(() => jest.clearAllMocks());

  it.each([Role.COMPANY_ADMIN, Role.VIEWER] as CleanRow['role'][])(
    'passes the %s role and manager to the invite and enrols the office',
    async (role) => {
      await writeImportRowInTx(tx, enrolments, {
        caller,
        tenantId: 't1',
        row: clean(role),
        managerUserId: 'adm-1',
        today: TODAY,
      });
      const call = (inviteInTx as jest.Mock).mock.calls[0][1];
      expect(call.role).toBe(role);
      expect(call.dto.managerId).toBe('adm-1');
      expect(call.allowInvitedManager).toBe(true);
      expect(enrolInTx).toHaveBeenCalledTimes(1);
      expect(enrolInTx.mock.calls[0][3]).toMatchObject({ officeId: 'off-1' });
    },
  );

  it('an admin row with no manager leaves the choice to the invite default (no invented manager)', async () => {
    await writeImportRowInTx(tx, enrolments, {
      caller,
      tenantId: 't1',
      row: clean(Role.COMPANY_ADMIN),
      managerUserId: null,
      today: TODAY,
    });
    expect(
      (inviteInTx as jest.Mock).mock.calls[0][1].dto.managerId,
    ).toBeUndefined();
  });

  it('no office column means no enrolment', async () => {
    await writeImportRowInTx(tx, enrolments, {
      caller,
      tenantId: 't1',
      row: clean(Role.VIEWER, { officeId: null }),
      managerUserId: null,
      today: TODAY,
    });
    expect(enrolInTx).not.toHaveBeenCalled();
  });

  it('a failed invite (e.g. a bad manager) stops the row before any enrolment', async () => {
    (inviteInTx as jest.Mock).mockRejectedValueOnce(
      new Error('MANAGER_NOT_ACTIVE'),
    );
    await expect(
      writeImportRowInTx(tx, enrolments, {
        caller,
        tenantId: 't1',
        row: clean(Role.COMPANY_ADMIN),
        managerUserId: 'x',
        today: TODAY,
      }),
    ).rejects.toThrow('MANAGER_NOT_ACTIVE');
    expect(enrolInTx).not.toHaveBeenCalled();
  });
});
