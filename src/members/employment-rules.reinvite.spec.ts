import type { PoolClient } from 'pg';
import { inviteInTx } from '../auth/invite-core';
import { InviteMemberDto } from '../auth/dto/invite-member.dto';
import { Role, type MembershipRole } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';

const TENANT = '22222222-2222-4222-8222-222222222222';
const caller: RequestUser = {
  userId: 'owner',
  tenantId: TENANT,
  role: Role.COMPANY_ADMIN,
  isOwner: true,
  platformAdmin: false,
  rawJwt: 'jwt',
};

/**
 * A removed member keeps their history and employee code when invited again.
 * The re-invite must clear the old exit date, otherwise a rejoined person
 * still reads as exited on pay, leave and attendance surfaces.
 */
function fakeTx() {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const query = jest.fn(async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    const has = (s: string) => sql.includes(s);
    if (has('is_company_admin')) {
      return {
        rows: [
          { platform_admin: false, disabled: false, is_company_admin: true },
        ],
      };
    }
    if (has('from public.tenants') || has('from public.country_codes')) {
      return { rows: [{}], rowCount: 1 };
    }
    if (has('from public.users\n        where country_code')) {
      return {
        rows: [
          {
            id: 'user-1',
            name: 'Asha',
            platform_admin: false,
            disabled: false,
          },
        ],
        rowCount: 1,
      };
    }
    if (has("and tenant_id = $2 and status <> 'removed'")) {
      return { rows: [], rowCount: 0 };
    }
    if (has("where user_id = $1 and status <> 'removed'")) {
      return { rows: [], rowCount: 0 };
    }
    if (has('order by m.is_owner desc')) {
      return { rows: [{ user_id: 'owner' }], rowCount: 1 };
    }
    if (/status = 'removed'\s+for update/.test(sql)) {
      return { rows: [{ id: 'old-membership' }], rowCount: 1 };
    }
    if (has("set status = 'invited'")) {
      return { rows: [{ employee_code: 'EMP-7' }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });
  return { tx: { query } as unknown as PoolClient, calls };
}

const dto = () =>
  Object.assign(new InviteMemberDto(), {
    countryCode: '+91',
    phoneNumber: '9876543210',
    name: 'Asha',
  });

const invite = (tx: PoolClient, role: MembershipRole) =>
  inviteInTx(tx, {
    caller,
    dto: dto(),
    tenantId: TENANT,
    role,
    skillIds: [],
  });

describe('employment rules — exit date reset on re-invite', () => {
  it('reactivates the removed membership with status invited and exit_date cleared', async () => {
    const { tx, calls } = fakeTx();

    const result = await invite(tx, Role.COMPANY_ADMIN);

    expect(result).toEqual({
      membershipUserId: 'user-1',
      employeeCode: 'EMP-7',
      wasReactivated: true,
    });
    const update = calls.find((c) => c.sql.includes("set status = 'invited'"));
    expect(update).toBeDefined();
    expect(update?.sql).toContain('exit_date = null');
    expect(update?.params).toEqual([
      'old-membership',
      Role.COMPANY_ADMIN,
      'owner',
      'owner',
    ]);
    expect(
      calls.some((c) => c.sql.includes('insert into public.memberships')),
    ).toBe(false);
  });
});
