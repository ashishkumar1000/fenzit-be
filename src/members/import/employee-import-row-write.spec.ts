jest.mock('../../auth/invite-core', () => ({
  inviteInTx: jest.fn(),
}));
jest.mock('../../common/members/audit-rows', () => ({
  insertAuditRows: jest.fn().mockResolvedValue(undefined),
}));

import type { PoolClient } from 'pg';
import { inviteInTx } from '../../auth/invite-core';
import { insertAuditRows } from '../../common/members/audit-rows';
import type { EnrolmentsService } from '../../attendance/enrolments.service';
import { Role } from '../../common/enums/role.enum';
import type { RequestUser } from '../../common/interfaces/request-user.interface';
import type { CleanRow } from './employee-import.row-rules';
import type { EmploymentRow } from '../employment-write';
import { writeImportRowInTx } from './employee-import-row-write';

const caller: RequestUser = {
  userId: 'owner',
  tenantId: 't1',
  role: Role.COMPANY_ADMIN,
  isOwner: true,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const cleanRow = (over: Partial<CleanRow> = {}): CleanRow => ({
  rowNumber: 2,
  fullName: 'Asha Rao',
  mobile: '9111111111',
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

const currentRow = (over: Partial<EmploymentRow> = {}): EmploymentRow => ({
  user_id: 'new-user',
  employee_code: 'EMP-1',
  join_date: null,
  exit_date: null,
  pan: null,
  date_of_birth: null,
  father_name: null,
  mother_name: null,
  spouse_name: null,
  pf_account_number: null,
  uan_number: null,
  esi_number: null,
  designation: null,
  department: null,
  bank_account_number: null,
  ifsc_code: null,
  bank_name: null,
  ...over,
});

function harness(current: EmploymentRow = currentRow(), updateError?: Error) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const tx = {
    query: jest.fn(async (sql: string, params: unknown[]) => {
      calls.push({ sql, params });
      if (sql.startsWith('update public.memberships')) {
        if (updateError) throw updateError;
        return { rowCount: 1, rows: [current] };
      }
      if (sql.includes('from public.memberships')) {
        return { rowCount: 1, rows: [current] };
      }
      throw new Error(`Unexpected statement: ${sql}`);
    }),
  } as unknown as PoolClient;
  const enrolInTx = jest.fn().mockResolvedValue(undefined);
  const enrolments = { enrolInTx } as unknown as EnrolmentsService;
  const input = {
    caller,
    tenantId: 't1',
    row: cleanRow(),
    managerUserId: null as string | null,
    today: '2026-12-05',
  };
  return { tx, calls, enrolInTx, enrolments, input };
}

const inviteCall = () => (inviteInTx as jest.Mock).mock.calls[0][1];

beforeEach(() => {
  jest.clearAllMocks();
  (inviteInTx as jest.Mock).mockResolvedValue({
    membershipUserId: 'new-user',
    employeeCode: 'EMP-9',
    wasReactivated: false,
  });
  (insertAuditRows as jest.Mock).mockResolvedValue(undefined);
});

describe('writeImportRowInTx — employment fields and guards', () => {
  it('refuses a row with no mobile before touching invite or database state', async () => {
    const h = harness();
    h.input.row = cleanRow({ mobile: null });
    await expect(
      writeImportRowInTx(h.tx, h.enrolments, h.input),
    ).rejects.toThrow('Import row without a mobile reached the commit');
    expect(inviteInTx).not.toHaveBeenCalled();
    expect(insertAuditRows).not.toHaveBeenCalled();
    expect(h.tx.query).not.toHaveBeenCalled();
  });

  it('skips the employment read and write when the row has no employment fields', async () => {
    const h = harness();
    const result = await writeImportRowInTx(h.tx, h.enrolments, h.input);
    expect(result).toEqual({ userId: 'new-user', wasReactivated: false });
    expect(h.tx.query).not.toHaveBeenCalled();
    expect(insertAuditRows).toHaveBeenCalledTimes(1);
    expect((insertAuditRows as jest.Mock).mock.calls[0][2]).toMatchObject({
      action: 'member.invite',
      details: {
        role: 'employee',
        reactivated: false,
        employee_code: 'EMP-9',
        source: 'import',
      },
    });
    expect(h.enrolInTx).not.toHaveBeenCalled();
  });

  it('forwards the row, tenant, role, skills and code to the shared invite', async () => {
    const h = harness();
    h.input.row = cleanRow({
      role: 'viewer',
      skillIds: ['skill-1', 'skill-2'],
      employeeCode: 'EMP-7',
    });
    h.input.managerUserId = 'mgr-1';
    await writeImportRowInTx(h.tx, h.enrolments, h.input);

    const call = inviteCall();
    expect(call.caller).toBe(caller);
    expect(call.tenantId).toBe('t1');
    expect(call.allowInvitedManager).toBe(true);
    expect(call.role).toBe('viewer');
    expect(call.skillIds).toEqual(['skill-1', 'skill-2']);
    expect(call.employeeCode).toBe('EMP-7');
    expect(call.dto).toMatchObject({
      countryCode: '+91',
      phoneNumber: '9111111111',
      name: 'Asha Rao',
      managerId: 'mgr-1',
    });
  });

  it('passes wasReactivated through to the result and the invite audit details', async () => {
    (inviteInTx as jest.Mock).mockResolvedValue({
      membershipUserId: 'new-user',
      employeeCode: 'EMP-1',
      wasReactivated: true,
    });
    const h = harness();
    const result = await writeImportRowInTx(h.tx, h.enrolments, h.input);
    expect(result).toEqual({ userId: 'new-user', wasReactivated: true });
    const audit = (insertAuditRows as jest.Mock).mock.calls[0][2];
    expect(audit.details).toMatchObject({
      reactivated: true,
      employee_code: 'EMP-1',
      source: 'import',
    });
  });

  it.each([
    ['pan', 'pan', 'ABCDE1234F'],
    ['fathersName', 'father_name', 'Rakesh Sharma'],
    ['mothersName', 'mother_name', 'Sunita Sharma'],
    ['spousesName', 'spouse_name', 'Neha Sharma'],
    ['pfAccount', 'pf_account_number', 'GJ/AHM/12345/000/0001'],
    ['uan', 'uan_number', '100123456789'],
    ['esiNumber', 'esi_number', '1234567890'],
    ['designation', 'designation', 'Senior Technician'],
    ['department', 'department', 'Field Service'],
    ['bankAccount', 'bank_account_number', '001234567890'],
    ['ifsc', 'ifsc_code', 'HDFC0001234'],
    ['bankName', 'bank_name', 'HDFC Bank'],
    ['dateOfBirth', 'date_of_birth', '1995-03-20'],
    ['joinDate', 'join_date', '2026-01-05'],
  ] as const)(
    'writes %s to column %s with an audit of the changed field',
    async (key, column, value) => {
      const h = harness();
      h.input.row = cleanRow({ [key]: value } as Partial<CleanRow>);
      await writeImportRowInTx(h.tx, h.enrolments, h.input);

      const update = h.calls.find((c) =>
        c.sql.includes('update public.memberships'),
      );
      expect(update?.params).toEqual(['new-user', 't1', value]);
      const audit = (insertAuditRows as jest.Mock).mock.calls[1][2];
      expect(audit.details.changed_fields).toEqual([column]);
    },
  );

  it('writes changed employment fields, audits them, and enrols with the joining date', async () => {
    const h = harness();
    h.input.row = cleanRow({
      pan: 'ABCDE1234F',
      designation: 'Tech',
      dateOfBirth: '1995-03-20',
      joinDate: '2026-01-05',
      officeId: 'off-1',
    });
    h.input.managerUserId = 'mgr-1';
    await writeImportRowInTx(h.tx, h.enrolments, h.input);

    expect(h.calls).toHaveLength(2);
    expect(h.calls[0].params).toEqual(['new-user', 't1']);
    expect(h.calls[1].sql).toContain('update public.memberships');
    expect(h.calls[1].params.slice(0, 2)).toEqual(['new-user', 't1']);
    expect(h.calls[1].params).toEqual(
      expect.arrayContaining([
        'ABCDE1234F',
        'Tech',
        '1995-03-20',
        '2026-01-05',
      ]),
    );

    expect(insertAuditRows).toHaveBeenCalledTimes(2);
    const updateAudit = (insertAuditRows as jest.Mock).mock.calls[1][2];
    expect(updateAudit).toMatchObject({
      actorUserId: 'owner',
      tenantId: 't1',
      action: 'member.employment_update',
      targetUserIds: ['new-user'],
      details: { source: 'import' },
    });
    expect(updateAudit.details.changed_fields).toEqual(
      expect.arrayContaining([
        'pan',
        'designation',
        'date_of_birth',
        'join_date',
      ]),
    );
    expect(h.enrolInTx).toHaveBeenCalledTimes(1);
    expect(h.enrolInTx.mock.calls[0][3]).toMatchObject({
      officeId: 'off-1',
      startDate: '2026-01-05',
    });
  });

  it('does nothing further when the employment values already match the membership', async () => {
    const h = harness(currentRow({ designation: 'Tech' }));
    h.input.row = cleanRow({ designation: 'Tech' });
    await writeImportRowInTx(h.tx, h.enrolments, h.input);

    expect(h.calls).toHaveLength(1);
    expect(h.enrolInTx).not.toHaveBeenCalled();
    expect(insertAuditRows).toHaveBeenCalledTimes(1);
    expect((insertAuditRows as jest.Mock).mock.calls[0][2].action).toBe(
      'member.invite',
    );
  });

  it('propagates an employment update failure so the caller can roll back the row', async () => {
    const h = harness(currentRow(), new Error('membership write failed'));
    h.input.row = cleanRow({ designation: 'Tech' });
    await expect(
      writeImportRowInTx(h.tx, h.enrolments, h.input),
    ).rejects.toThrow('Failed to save the employment record');
    expect(h.enrolInTx).not.toHaveBeenCalled();
    expect(insertAuditRows).toHaveBeenCalledTimes(1);
  });
});
