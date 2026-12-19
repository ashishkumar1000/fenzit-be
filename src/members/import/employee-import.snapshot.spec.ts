import type { PoolClient } from 'pg';
import { loadSnapshot } from './employee-import.snapshot';

const TENANT = '00000000-0000-4000-8000-000000000001';

interface MemberRow {
  user_id: string;
  status: string;
  role: string;
  disabled: boolean;
  phone: string;
  country_code: string;
  employee_code: string | null;
}

interface PhoneRow {
  phone: string;
  user_id: string;
  platform_admin: boolean;
  disabled: boolean;
  in_this_company: boolean;
  live_elsewhere: boolean;
  own_status: string | null;
  own_role: string | null;
}

function fakeTx(data: {
  offices?: { id: string; name: string }[];
  skills?: { id: string; name: string }[];
  members?: MemberRow[];
  phones?: PhoneRow[];
}) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const tx = {
    query: jest.fn(async (sql: string, params: unknown[]) => {
      calls.push({ sql, params });
      if (sql.includes('attendance_offices')) {
        return { rows: data.offices ?? [] };
      }
      if (sql.includes('from public.skills')) {
        return { rows: data.skills ?? [] };
      }
      if (sql.includes('from public.users u')) {
        return { rows: data.phones ?? [] };
      }
      if (sql.includes('from public.memberships m')) {
        return { rows: data.members ?? [] };
      }
      throw new Error(`Unexpected statement: ${sql}`);
    }),
  } as unknown as PoolClient;
  return { tx, calls };
}

describe('loadSnapshot (employee import)', () => {
  const member = (over: Partial<MemberRow> = {}): MemberRow => ({
    user_id: 'u1',
    status: 'active',
    role: 'employee',
    disabled: false,
    phone: '9111111111',
    country_code: '+91',
    employee_code: 'EMP-1',
    ...over,
  });

  const phoneRow = (over: Partial<PhoneRow> = {}): PhoneRow => ({
    phone: '9111111111',
    user_id: 'u1',
    platform_admin: false,
    disabled: false,
    in_this_company: true,
    live_elsewhere: false,
    own_status: 'active',
    own_role: 'employee',
    ...over,
  });

  it('loads offices, skills, members and phone states in one fixed set of queries', async () => {
    const { tx, calls } = fakeTx({
      offices: [{ id: 'off-1', name: 'HQ' }],
      skills: [{ id: 's1', name: 'AC Service' }],
      members: [
        member(),
        member({
          user_id: 'u2',
          phone: '9222222222',
          country_code: '+44',
          employee_code: 'emp-2',
          status: 'invited',
        }),
        member({
          user_id: 'u3',
          phone: '9444444444',
          country_code: '+44',
          employee_code: null,
        }),
      ],
      phones: [
        phoneRow(),
        phoneRow({
          phone: '9333333333',
          user_id: 'u3',
          platform_admin: true,
          disabled: true,
          in_this_company: false,
          live_elsewhere: true,
          own_status: null,
          own_role: null,
        }),
      ],
    });

    const snap = await loadSnapshot(tx, TENANT, ['9111111111', '9333333333']);

    expect(snap.offices).toEqual([{ id: 'off-1', name: 'HQ' }]);
    expect(snap.skills).toEqual([{ id: 's1', name: 'AC Service' }]);
    expect(snap.employeeCodes).toEqual(
      new Map([
        ['EMP-1', { userId: 'u1', status: 'active' }],
        ['emp-2', { userId: 'u2', status: 'invited' }],
      ]),
    );
    expect(snap.membersById.size).toBe(3);
    expect(snap.membersById.get('u2')).toEqual({
      status: 'invited',
      role: 'employee',
      disabled: false,
    });
    // Only +91 numbers are reachable as managers by mobile.
    expect(snap.memberIdByPhone).toEqual(new Map([['9111111111', 'u1']]));
    // Codes match case-insensitively, so lookups are upper-cased.
    expect(snap.memberIdByCode).toEqual(
      new Map([
        ['EMP-1', 'u1'],
        ['EMP-2', 'u2'],
      ]),
    );

    expect(snap.phones.get('9111111111')).toEqual({
      inThisCompany: { status: 'active', role: 'employee', userId: 'u1' },
      liveElsewhere: false,
      blocked: null,
    });
    // Platform staff win over disabled; no membership means no company state.
    expect(snap.phones.get('9333333333')).toEqual({
      inThisCompany: null,
      liveElsewhere: true,
      blocked: 'staff',
    });

    expect(calls).toHaveLength(4);
    expect(calls[0].params).toEqual([TENANT]);
    expect(calls[2].params).toEqual([TENANT]);
    expect(calls[3].params).toEqual([['9111111111', '9333333333'], TENANT]);
  });

  it('maps a disabled non-staff phone and preserves a removed own membership status', async () => {
    const { tx } = fakeTx({
      phones: [
        phoneRow({
          phone: '9444444444',
          user_id: 'u4',
          disabled: true,
          own_status: 'removed',
          own_role: 'technician',
        }),
        phoneRow({
          phone: '9555555555',
          user_id: 'u5',
          in_this_company: true,
          own_status: null,
          own_role: null,
        }),
      ],
    });
    const snap = await loadSnapshot(tx, TENANT, ['9444444444', '9555555555']);
    expect(snap.phones.get('9444444444')).toEqual({
      inThisCompany: { status: 'removed', role: 'technician', userId: 'u4' },
      liveElsewhere: false,
      blocked: 'disabled',
    });
    expect(snap.phones.get('9555555555')).toEqual({
      inThisCompany: null,
      liveElsewhere: false,
      blocked: null,
    });
  });

  it('skips the phone lookup when the file has no phone numbers', async () => {
    const { tx, calls } = fakeTx({});
    const snap = await loadSnapshot(tx, TENANT, []);
    expect(snap.phones.size).toBe(0);
    expect(calls).toHaveLength(3);
    expect(calls.some((c) => c.sql.includes('from public.users u'))).toBe(
      false,
    );
  });

  it('returns an empty snapshot for a company with no reference data', async () => {
    const { tx } = fakeTx({});
    const snap = await loadSnapshot(tx, TENANT, ['9111111111']);
    expect(snap).toEqual({
      offices: [],
      skills: [],
      employeeCodes: new Map(),
      phones: new Map(),
      membersById: new Map(),
      memberIdByPhone: new Map(),
      memberIdByCode: new Map(),
    });
  });
});
