import type { PoolClient } from 'pg';
import type { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import type { PgPoolFactory } from '../common/pg/pg-pool.factory';
import type { StorageService } from '../storage/storage.service';
import { MembersService } from './members.service';

const caller: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-A',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

interface TreeRow {
  user_id: string;
  manager_id: string | null;
  role: string;
  is_owner: boolean;
  status: string;
  disabled: boolean;
}

const treeRow = (over: Partial<TreeRow> = {}): TreeRow => ({
  user_id: 'member-1',
  manager_id: null,
  role: 'company_admin',
  is_owner: false,
  status: 'active',
  disabled: false,
  ...over,
});

function gateService(opts: {
  member?: Record<string, unknown>;
  statusMember?: Record<string, unknown>;
  treeRows: TreeRow[];
  defaultManager?: string;
}) {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const tx = {
    query: jest.fn((sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      const has = (s: string) => sql.includes(s);
      if (has('attendance_lock_tenant')) return { rows: [], rowCount: 0 };
      if (has('as is_company_admin')) {
        return {
          rows: [
            { platform_admin: false, disabled: false, is_company_admin: true },
          ],
          rowCount: 1,
        };
      }
      if (has('from public.tenants')) return { rows: [], rowCount: 1 };
      if (has('as serves')) return { rows: [{ serves: false }], rowCount: 1 };
      if (has('order by m.is_owner desc')) {
        return {
          rows: [{ user_id: opts.defaultManager ?? 'owner' }],
          rowCount: 1,
        };
      }
      if (has('with recursive down')) return { rows: [], rowCount: 0 };
      if (has('with recursive live') && has('subtree_depth')) {
        return {
          rows: [{ cycle: false, manager_ancestors: 0, subtree_depth: 0 }],
          rowCount: 1,
        };
      }
      if (has('m.role::text')) {
        return { rows: opts.treeRows, rowCount: opts.treeRows.length };
      }
      if (
        has(
          'select status, role, employee_code, manager_id, is_owner from public.memberships',
        )
      ) {
        const row = opts.statusMember;
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (
        has(
          'select id, role, status, manager_id, is_owner from public.memberships',
        )
      ) {
        const row = opts.member;
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (has('update public.memberships')) return { rows: [], rowCount: 1 };
      if (has('insert into public.audit_log')) return { rows: [], rowCount: 1 };
      throw new Error(`unclassified query: ${sql}`);
    }),
  };
  const pg = {
    withTransaction: (work: (client: PoolClient) => Promise<unknown>) =>
      work(tx as unknown as PoolClient),
  } as unknown as PgPoolFactory;
  const factory = {
    createAdmin: jest.fn(() => ({ from: jest.fn(), rpc: jest.fn() })),
  } as unknown as jest.Mocked<SupabaseClientFactory>;
  const storage = { presignReadUrl: jest.fn() } as unknown as StorageService;
  return { service: new MembersService(factory, storage, pg), queries };
}

const baseTree = (): TreeRow[] => [
  treeRow({ user_id: 'owner', is_owner: true }),
  treeRow({ user_id: 'a1', manager_id: 'owner' }),
  treeRow({ user_id: 'a2', manager_id: 'owner' }),
  treeRow({ user_id: 'member-1', role: 'employee' }),
  treeRow({ user_id: 'a3', manager_id: 'member-1' }),
];

describe('MembersService — authority tree mutation gate outcomes', () => {
  it('changeRole: refuses a peer admin when promoting a manager makes them a tracked admin above another admin', async () => {
    const { service, queries } = gateService({
      member: {
        id: 'm-1',
        role: 'employee',
        status: 'active',
        manager_id: 'a1',
        is_owner: false,
      },
      treeRows: baseTree().map((r) =>
        r.user_id === 'member-1' ? { ...r, manager_id: 'a1' } : r,
      ),
    });

    const err = await service
      .changeRole(
        { ...caller, userId: 'a2' },
        'member-1',
        'company_admin' as never,
      )
      .catch((e: unknown) => e);

    expect((err as { status?: number }).status).toBe(403);
    expect((err as { getResponse: () => unknown }).getResponse()).toMatchObject(
      { error_code: 'FORBIDDEN' },
    );
    expect(queries.some((q) => q.sql.includes('set role = $2'))).toBe(false);
  });

  it('changeRole: refuses an admin when the default manager re-parents a tracked admin to a peer admin', async () => {
    const { service, queries } = gateService({
      member: {
        id: 'm-1',
        role: 'employee',
        status: 'active',
        manager_id: null,
        is_owner: false,
      },
      defaultManager: 'a2',
      treeRows: baseTree(),
    });

    const err = await service
      .changeRole({ ...caller, userId: 'a1' }, 'member-1', 'viewer' as never)
      .catch((e: unknown) => e);

    expect((err as { status?: number }).status).toBe(403);
    expect((err as { getResponse: () => unknown }).getResponse()).toMatchObject(
      { error_code: 'FORBIDDEN' },
    );
    expect(queries.some((q) => q.sql.includes('set role = $2'))).toBe(false);
  });

  it('setActive: refuses a peer admin when deactivating a manager re-parents a tracked admin to them', async () => {
    const { service, queries } = gateService({
      statusMember: {
        status: 'active',
        role: 'employee',
        employee_code: 'EMP-1',
        manager_id: 'a1',
        is_owner: false,
      },
      defaultManager: 'a2',
      treeRows: baseTree().map((r) =>
        r.user_id === 'member-1' ? { ...r, manager_id: 'a1' } : r,
      ),
    });

    const err = await service
      .setActive({ ...caller, userId: 'a2' }, 'member-1', false)
      .catch((e: unknown) => e);

    expect((err as { status?: number }).status).toBe(403);
    expect((err as { getResponse: () => unknown }).getResponse()).toMatchObject(
      { error_code: 'FORBIDDEN' },
    );
    expect(queries.some((q) => q.sql.includes('set status = $1'))).toBe(false);
  });
});
