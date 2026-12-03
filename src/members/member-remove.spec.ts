import { ConflictException } from '@nestjs/common';
import { Role } from '../common/enums/role.enum';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { removeInTx } from './member-remove';

/**
 * Story 28-2: the shared removal (HTTP DELETE and the import undo) refuses the
 * company owner before it moves anyone. The database has the same check; this
 * is the plain 409 a client reads first.
 */
describe('removeInTx — the owner guard (story 28-2)', () => {
  const caller: RequestUser = {
    userId: 'admin-1',
    tenantId: 'tenant-A',
    role: Role.COMPANY_ADMIN,
    platformAdmin: false,
    rawJwt: 'jwt',
  };
  const logger = { error: jest.fn() };

  function txFor(member: Record<string, unknown> | null) {
    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    const tx = {
      query: jest.fn((sql: string, params?: unknown[]) => {
        queries.push({ sql, params });
        if (sql.includes('attendance_lock_tenant')) return { rows: [] };
        if (sql.includes('as is_company_admin')) {
          return {
            rows: [
              {
                platform_admin: false,
                disabled: false,
                is_company_admin: true,
              },
            ],
          };
        }
        if (sql.includes('from public.tenants')) {
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes('select id, role, status, manager_id, is_owner')) {
          return { rows: member ? [member] : [] };
        }
        if (sql.includes('insert into public.audit_log')) {
          return { rowCount: 1, rows: [] };
        }
        return { rowCount: 0, rows: [] };
      }),
    };
    return { tx, queries };
  }

  const call = (
    tx: ReturnType<typeof txFor>['tx'],
    memberUserId = 'member-1',
  ) =>
    removeInTx(tx as never, {
      actorUserId: 'admin-1',
      tenantId: 'tenant-A',
      memberUserId,
      caller,
      logger,
    }).catch((e: unknown) => e);

  it('refuses an owner row with 409 OWNER_PROTECTED and performs no write', async () => {
    const { tx, queries } = txFor({
      id: 'membership-1',
      role: 'company_admin',
      status: 'active',
      manager_id: null,
      is_owner: true,
    });

    const err = await call(tx);

    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getResponse()).toMatchObject({
      error_code: 'OWNER_PROTECTED',
      message:
        "The owner can't be removed or changed. Contact Fenzit support to change the owner.",
    });
    expect(
      queries.some(
        (q) =>
          q.sql.includes("set status = 'removed'") ||
          q.sql.includes('insert into public.audit_log') ||
          q.sql.includes('set manager_id = $3'),
      ),
    ).toBe(false);
  });

  it('still removes a non-owner through the same guard', async () => {
    const { tx, queries } = txFor({
      id: 'membership-1',
      role: 'employee',
      status: 'active',
      manager_id: null,
      is_owner: false,
    });

    await expect(call(tx)).resolves.toBeUndefined();
    expect(queries.some((q) => q.sql.includes("set status = 'removed'"))).toBe(
      true,
    );
  });
});
