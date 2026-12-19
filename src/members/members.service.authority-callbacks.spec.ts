import { Logger } from '@nestjs/common';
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

function build(opts: {
  member?: Record<string, unknown>;
  statusMember?: Record<string, unknown>;
  treeRows: TreeRow[];
  reportIds?: string[];
  rpcResult?: { data: unknown; error: unknown };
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
      if (has('order by m.is_owner desc')) {
        return { rows: [{ user_id: 'owner' }], rowCount: 1 };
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
      if (has('select r.id, r.request_id')) return { rows: [], rowCount: 0 };
      if (has('from public.jobs j') && has("status = 'pending_approval'")) {
        return { rows: [], rowCount: 0 };
      }
      if (has('select m.user_id from public.memberships m')) {
        return { rows: [], rowCount: 0 };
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
      if (has('insert into public.audit_log')) {
        const targets = (params[3] as string[]) ?? [];
        return { rows: [], rowCount: targets.length };
      }
      if (has('set manager_id = $3, updated_at = now()')) {
        const ids = opts.reportIds ?? [];
        return {
          rows: ids.map((user_id) => ({ user_id })),
          rowCount: ids.length,
        };
      }
      if (has('update public.memberships')) return { rows: [], rowCount: 1 };
      throw new Error(`unclassified query: ${sql}`);
    }),
  };
  const pg = {
    withTransaction: (work: (client: PoolClient) => Promise<unknown>) =>
      work(tx as unknown as PoolClient),
  } as unknown as PgPoolFactory;
  const rpc = jest
    .fn()
    .mockResolvedValue(opts.rpcResult ?? { data: null, error: null });
  const factory = {
    createAdmin: jest.fn(() => ({ from: jest.fn(), rpc })),
  } as unknown as jest.Mocked<SupabaseClientFactory>;
  const storage = { presignReadUrl: jest.fn() } as unknown as StorageService;
  return {
    service: new MembersService(factory, storage, pg),
    queries,
    rpc,
    tx,
  };
}

const treeRow = (over: Partial<TreeRow> = {}): TreeRow => ({
  user_id: 'member-1',
  manager_id: null,
  role: 'employee',
  is_owner: false,
  status: 'active',
  disabled: false,
  ...over,
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('MembersService.changeRole — authority callback and default pointer', () => {
  it('applies the role change to the loaded tree and assigns the default manager when none', async () => {
    const { service, queries } = build({
      member: {
        id: 'm-1',
        role: 'employee',
        status: 'active',
        manager_id: null,
        is_owner: false,
      },
      treeRows: [treeRow()],
    });

    await expect(
      service.changeRole(caller, 'member-1', 'viewer' as never),
    ).resolves.toEqual({
      userId: 'member-1',
      oldRole: 'employee',
      newRole: 'viewer',
    });

    const update = queries.find((q) => q.sql.includes('set role = $2'));
    expect(update?.params).toEqual(['m-1', 'viewer', 'owner']);
    const audit = queries.find((q) =>
      q.sql.includes('insert into public.audit_log'),
    );
    expect(audit?.params[2]).toBe('member.role_change');
    expect(JSON.parse(String(audit?.params[4]))).toMatchObject({
      old_role: 'employee',
      new_role: 'viewer',
      assigned_manager_id: 'owner',
    });
  });
});

describe('MembersService.setActive — deactivation tree callback and audit failures', () => {
  function setActiveHarness(
    rpcResult?: { data: unknown; error: unknown },
    rpcRejects?: Error,
  ) {
    const h = build({
      statusMember: {
        status: 'active',
        role: 'employee',
        employee_code: 'EMP-1',
        manager_id: null,
        is_owner: false,
      },
      treeRows: [
        treeRow(),
        treeRow({
          user_id: 'report-1',
          manager_id: 'member-1',
        }),
      ],
      reportIds: ['report-1'],
      rpcResult,
    });
    if (rpcRejects) h.rpc.mockRejectedValueOnce(rpcRejects);
    return h;
  }

  it('reparents the reports in the tree and on the table, and records the deactivation audit', async () => {
    const { service, queries, rpc } = setActiveHarness();

    const result = await service.setActive(caller, 'member-1', false);

    expect(result).toEqual({
      userId: 'member-1',
      status: 'deactivated',
      employeeCode: 'EMP-1',
    });
    const reparent = queries.find((q) =>
      q.sql.includes('set manager_id = $3, updated_at = now()'),
    );
    expect(reparent?.params).toEqual(['tenant-A', 'member-1', 'owner']);
    const audit = queries.find(
      (q) =>
        q.sql.includes('insert into public.audit_log') &&
        q.params[2] === 'member.reparent',
    );
    expect(JSON.parse(String(audit?.params[4]))).toMatchObject({
      old_manager_id: 'member-1',
      new_manager_id: 'owner',
      deactivated_manager_id: 'member-1',
    });
    expect(rpc).toHaveBeenCalledWith(
      'write_audit_row',
      expect.objectContaining({
        p_action: 'member.deactivated',
        p_tenant_id: 'tenant-A',
        p_target_user: 'member-1',
        p_details: { employee_code: 'EMP-1' },
      }),
    );
  });

  it('still succeeds when the audit RPC resolves with an error, logging it', async () => {
    const logError = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const { service } = setActiveHarness({
      data: null,
      error: { code: 'PT403', message: 'forbidden' },
    });

    await expect(
      service.setActive(caller, 'member-1', false),
    ).resolves.toMatchObject({ status: 'deactivated' });
    expect(logError).toHaveBeenCalledWith(
      'Failed to write the member audit entry:',
      expect.objectContaining({
        error: { code: 'PT403', message: 'forbidden' },
      }),
    );
  });

  it('still succeeds when the audit RPC rejects, logging it', async () => {
    const logError = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const { service } = setActiveHarness(undefined, new Error('network down'));

    await expect(
      service.setActive(caller, 'member-1', false),
    ).resolves.toMatchObject({ status: 'deactivated' });
    expect(logError).toHaveBeenCalledWith(
      'Failed to write the member audit entry:',
      expect.objectContaining({ error: expect.any(Error) }),
    );
  });
});
