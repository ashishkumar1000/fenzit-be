import type { PoolClient } from 'pg';
import { inviteInTx } from './invite-core';
import { InviteMemberDto } from './dto/invite-member.dto';
import { statusAndCode } from '../members/tree-fixture-spec';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { Role, type MembershipRole } from '../common/enums/role.enum';

/**
 * Plan 28-20 §3: an admin or viewer is invited with a manager under the same
 * rules as an employee (decision K: no named manager -> the company default,
 * the owner). The tx answers by SQL fragment; the manager guards and the
 * default-manager lookup are the real ones.
 */
const TENANT = '22222222-2222-4222-8222-222222222222';
const caller: RequestUser = {
  userId: 'owner',
  tenantId: TENANT,
  role: Role.COMPANY_ADMIN,
  isOwner: true,
  platformAdmin: false,
  rawJwt: 'jwt',
};

interface World {
  manager?: { status: string; disabled: boolean } | null;
  cycle?: boolean;
  ancestors?: number;
  callerIsAdmin?: boolean;
  removedMembership?: boolean;
}

function fakeTx(w: World = {}) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const manager =
    w.manager === undefined ? { status: 'active', disabled: false } : w.manager;
  const query = jest.fn(async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    const has = (s: string) => sql.includes(s);
    if (has('is_company_admin')) {
      return {
        rows: [
          {
            platform_admin: false,
            disabled: false,
            is_company_admin: w.callerIsAdmin ?? true,
          },
        ],
      };
    }
    if (has('from public.tenants') || has('from public.country_codes'))
      return { rows: [{}], rowCount: 1 };
    if (has('from public.users\n        where country_code'))
      return { rows: [], rowCount: 0 };
    if (has('insert into public.users')) return { rows: [{ id: 'new-user' }] };
    if (has('and is_owner')) return { rows: [], rowCount: 0 };
    if (has('for share')) return { rows: manager ? [manager] : [] };
    if (has('with recursive live')) {
      return {
        rows: [
          {
            cycle: w.cycle ?? false,
            manager_ancestors: w.ancestors ?? 1,
            subtree_depth: 0,
          },
        ],
      };
    }
    if (has('order by m.is_owner desc'))
      return { rows: [{ user_id: 'owner' }] };
    if (/status = 'removed'\s+for update/.test(sql)) {
      return w.removedMembership ? { rows: [{ id: 'old-m' }] } : { rows: [] };
    }
    if (has("set status = 'invited'"))
      return { rows: [{ employee_code: 'EMP-1' }] };
    if (has('insert into public.memberships'))
      return { rows: [{ employee_code: 'EMP-9' }] };
    return { rows: [], rowCount: 0 };
  });
  return { tx: { query } as unknown as PoolClient, calls };
}

const dto = (managerId?: string) =>
  Object.assign(new InviteMemberDto(), {
    countryCode: '+91',
    phoneNumber: '9876543210',
    name: 'Asha',
    managerId,
  });

const invite = (
  tx: PoolClient,
  role: MembershipRole,
  managerId?: string,
  extra: object = {},
) =>
  inviteInTx(tx, {
    caller,
    dto: dto(managerId),
    tenantId: TENANT,
    role,
    skillIds: [],
    employeeCode: 'EMP-9',
    ...extra,
  });

const membershipInsert = (calls: Array<{ sql: string; params: unknown[] }>) =>
  calls.find((c) => c.sql.includes('insert into public.memberships'));

describe.each([Role.COMPANY_ADMIN, Role.VIEWER] as MembershipRole[])(
  'invite a %s with a manager',
  (role) => {
    it('refuses a whitespace-only name before any user or membership write', async () => {
      const { tx, calls } = fakeTx();
      const blank = Object.assign(new InviteMemberDto(), {
        countryCode: '+91',
        phoneNumber: '9876543210',
        name: '   ',
      });
      await expect(
        inviteInTx(tx, {
          caller,
          dto: blank,
          tenantId: TENANT,
          role: Role.EMPLOYEE,
          skillIds: [],
          employeeCode: 'EMP-9',
        }),
      ).rejects.toMatchObject({
        status: 400,
        response: {
          error_code: 'VALIDATION_ERROR',
          message: "Please enter the employee's name.",
        },
      });
      expect(
        calls.some((c) => c.sql.includes('insert into public.users')),
      ).toBe(false);
      expect(
        calls.some((c) => c.sql.includes('insert into public.memberships')),
      ).toBe(false);
      expect(calls.some((c) => c.sql.includes('from public.tenants'))).toBe(
        false,
      );
      expect(
        calls.some((c) => c.sql.includes('from public.country_codes')),
      ).toBe(false);
    });

    it('stores the named manager and the role', async () => {
      const { tx, calls } = fakeTx();
      await invite(tx, role, 'a1');
      expect(membershipInsert(calls)?.params).toEqual([
        'new-user',
        TENANT,
        role,
        'EMP-9',
        'owner',
        'a1',
      ]);
    });

    it('runs the same manager guards as an employee (existence, status, cycle probe)', async () => {
      const { tx, calls } = fakeTx();
      await invite(tx, role, 'a1');
      expect(calls.some((c) => c.sql.includes('for share'))).toBe(true);
      expect(calls.some((c) => c.sql.includes('with recursive live'))).toBe(
        true,
      );
    });

    it('with no manager named lands on the company default, the owner (decision K)', async () => {
      const { tx, calls } = fakeTx();
      await invite(tx, role);
      expect(membershipInsert(calls)?.params[5]).toBe('owner');
    });

    it('refuses an unknown manager with 404 and writes no membership', async () => {
      const { tx, calls } = fakeTx({ manager: null });
      expect(await statusAndCode(invite(tx, role, 'ghost'))).toEqual([
        404,
        'RESOURCE_NOT_FOUND',
      ]);
      expect(membershipInsert(calls)).toBeUndefined();
    });

    it.each([
      ['disabled', { status: 'active', disabled: true }],
      ['removed', { status: 'removed', disabled: false }],
      ['still invited', { status: 'invited', disabled: false }],
    ])(
      'refuses a manager who is %s (422 MANAGER_NOT_ACTIVE)',
      async (_n, manager) => {
        const { tx, calls } = fakeTx({ manager });
        expect(await statusAndCode(invite(tx, role, 'm1'))).toEqual([
          422,
          'MANAGER_NOT_ACTIVE',
        ]);
        expect(membershipInsert(calls)).toBeUndefined();
      },
    );

    it('the import may name a manager still on their invite', async () => {
      const { tx, calls } = fakeTx({
        manager: { status: 'invited', disabled: false },
      });
      await invite(tx, role, 'm1', { allowInvitedManager: true });
      expect(membershipInsert(calls)?.params[5]).toBe('m1');
    });

    it('refuses a chain that would be too deep (409 HIERARCHY_DEPTH)', async () => {
      const { tx } = fakeTx({ ancestors: 19 });
      expect(await statusAndCode(invite(tx, role, 'a1'))).toEqual([
        409,
        'HIERARCHY_DEPTH',
      ]);
    });

    it('a cycle probe hit is refused (409 HIERARCHY_CYCLE)', async () => {
      const { tx } = fakeTx({ cycle: true });
      expect(await statusAndCode(invite(tx, role, 'a1'))).toEqual([
        409,
        'HIERARCHY_CYCLE',
      ]);
    });

    it('a reactivated removed member gets the manager too', async () => {
      const { tx, calls } = fakeTx({ removedMembership: true });
      await invite(tx, role, 'a1');
      const update = calls.find((c) =>
        c.sql.includes("set status = 'invited'"),
      );
      expect(update?.params).toEqual(['old-m', role, 'owner', 'a1']);
    });
  },
);

describe('invite authority', () => {
  it('a caller who is not a company admin cannot invite anyone, admin or viewer', async () => {
    for (const role of [Role.COMPANY_ADMIN, Role.VIEWER] as MembershipRole[]) {
      const { tx, calls } = fakeTx({ callerIsAdmin: false });
      expect(await statusAndCode(invite(tx, role, 'a1'))).toEqual([
        403,
        'FORBIDDEN',
      ]);
      expect(membershipInsert(calls)).toBeUndefined();
    }
  });
});
