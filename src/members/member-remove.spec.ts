import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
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

  function txFor(
    member: Record<string, unknown> | null,
    opts: {
      treeRows?: unknown[];
      tenantExists?: boolean;
      servesManager?: boolean;
      defaultManager?: string;
    } = {},
  ) {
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
          return { rowCount: opts.tenantExists === false ? 0 : 1, rows: [] };
        }
        if (sql.includes('as serves')) {
          return opts.servesManager
            ? { rowCount: 1, rows: [{ serves: true }] }
            : { rowCount: 0, rows: [] };
        }
        if (sql.includes('order by m.is_owner desc')) {
          return opts.defaultManager
            ? { rowCount: 1, rows: [{ user_id: opts.defaultManager }] }
            : { rowCount: 0, rows: [] };
        }
        if (
          sql.includes('with recursive live') &&
          sql.includes('subtree_depth')
        ) {
          return {
            rowCount: 1,
            rows: [{ cycle: false, manager_ancestors: 0, subtree_depth: 0 }],
          };
        }
        if (sql.includes('m.role::text')) {
          return {
            rows: opts.treeRows ?? [],
            rowCount: (opts.treeRows ?? []).length,
          };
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
    extra: {
      via?: 'import_undo';
      skipApprovalDiff?: boolean;
      caller?: RequestUser;
    } = {},
  ) => {
    const actingCaller = extra.caller ?? caller;
    return removeInTx(tx as never, {
      actorUserId: actingCaller.userId,
      tenantId: 'tenant-A',
      memberUserId,
      caller: actingCaller,
      logger,
      ...extra,
    }).catch((e: unknown) => e);
  };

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

  it('marks the leaver removed and reparents reports in the authority tree copy', async () => {
    const treeRow = (over: Record<string, unknown>) => ({
      user_id: 'member-1',
      manager_id: null,
      role: 'employee',
      is_owner: false,
      status: 'active',
      disabled: false,
      ...over,
    });
    const { tx, queries } = txFor(
      {
        id: 'membership-1',
        role: 'employee',
        status: 'active',
        manager_id: null,
        is_owner: false,
      },
      {
        treeRows: [
          treeRow({ user_id: 'member-1' }),
          treeRow({ user_id: 'report-1', manager_id: 'member-1' }),
        ],
      },
    );

    await expect(call(tx)).resolves.toBeUndefined();

    expect(queries.some((q) => q.sql.includes('m.role::text'))).toBe(true);
    const audit = queries.find(
      (q) =>
        q.sql.includes('insert into public.audit_log') &&
        q.params?.[2] === 'member.remove',
    );
    expect(audit?.params?.[4]).toContain('"old_role":"employee"');
  });

  const gateTreeRows = () => {
    const base = {
      manager_id: null,
      role: 'company_admin',
      is_owner: false,
      status: 'active',
      disabled: false,
    };
    return [
      { ...base, user_id: 'owner', is_owner: true },
      { ...base, user_id: 'a1', manager_id: 'owner' },
      { ...base, user_id: 'a2', manager_id: 'owner' },
      { ...base, user_id: 'fresh', role: 'employee', manager_id: 'a1' },
      { ...base, user_id: 'a3', manager_id: 'fresh' },
    ];
  };
  const gateMember = {
    id: 'm-fresh',
    role: 'employee',
    status: 'active',
    manager_id: 'a1',
    is_owner: false,
  };
  const gateOpts = () => ({
    servesManager: false,
    defaultManager: 'a2',
    treeRows: gateTreeRows(),
  });

  it('ties the gate to the tree copy: refuses a peer admin when the removed manager hands a tracked admin to their branch', async () => {
    const { tx, queries } = txFor(gateMember, gateOpts());

    const err = await call(tx, 'fresh', {
      caller: { ...caller, userId: 'a2' },
    });

    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toMatchObject({
      error_code: 'FORBIDDEN',
    });
    expect(queries.some((q) => q.sql.includes("set status = 'removed'"))).toBe(
      false,
    );
  });

  it('allows the admin already above the removed manager to do the same removal', async () => {
    const { tx, queries } = txFor(gateMember, gateOpts());

    await expect(
      call(tx, 'fresh', { caller: { ...caller, userId: 'a1' } }),
    ).resolves.toBeUndefined();
    expect(queries.some((q) => q.sql.includes("set status = 'removed'"))).toBe(
      true,
    );
  });

  it('skips the authority gate and approval diff when run by an import undo', async () => {
    const { tx, queries } = txFor({
      id: 'membership-1',
      role: 'employee',
      status: 'active',
      manager_id: null,
      is_owner: false,
    });

    await expect(
      call(tx, 'member-1', { via: 'import_undo', skipApprovalDiff: true }),
    ).resolves.toBeUndefined();

    expect(queries.some((q) => q.sql.includes('m.role::text'))).toBe(false);
    expect(
      queries.some((q) => q.sql.includes('select r.id, r.request_id')),
    ).toBe(false);
    const audit = queries.find(
      (q) =>
        q.sql.includes('insert into public.audit_log') &&
        q.params?.[2] === 'member.remove',
    );
    expect(audit?.params?.[4]).toContain('"via":"import_undo"');
  });

  it('answers 404 when the company no longer exists, before any lock or write', async () => {
    const { tx, queries } = txFor(
      {
        id: 'membership-1',
        role: 'employee',
        status: 'active',
        manager_id: null,
        is_owner: false,
      },
      { tenantExists: false },
    );

    const err = await call(tx);

    expect(err).toBeInstanceOf(NotFoundException);
    expect((err as NotFoundException).getResponse()).toMatchObject({
      error_code: 'RESOURCE_NOT_FOUND',
      message: 'Not found',
    });
    expect(queries.some((q) => q.sql.includes('attendance_lock_tenant'))).toBe(
      false,
    );
    expect(queries.some((q) => q.sql.includes("set status = 'removed'"))).toBe(
      false,
    );
  });
});
