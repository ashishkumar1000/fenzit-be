jest.mock('../member-remove', () => ({
  removeInTx: jest.fn().mockResolvedValue(undefined),
}));

import { ConflictException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { Role } from '../../common/enums/role.enum';
import type { RequestUser } from '../../common/interfaces/request-user.interface';
import type { PgPoolFactory } from '../../common/pg/pg-pool.factory';
import { removeInTx } from '../member-remove';
import { EmployeeImportUndoService } from './employee-import-undo.service';

const user: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-A',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const CREATED_AT = new Date('2026-12-01T10:00:00.000Z');

interface World {
  batchStatus?: string | null;
  created?: Array<{
    user_id: string;
    name: string;
    status: string;
    was_reactivated: boolean;
    other_batch: boolean;
  }>;
  managers?: Array<{ manager_id: string }>;
  uses?: Array<{ user_id: string; reason: string }>;
  removeError?: unknown;
}

function build(world: World) {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const tx = {
    query: jest.fn((sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (sql.includes('attendance_lock_tenant'))
        return { rows: [], rowCount: 0 };
      if (sql.includes('select id::text as id, status, created_at')) {
        if (world.batchStatus === null || world.batchStatus === undefined) {
          return { rows: [], rowCount: 0 };
        }
        return {
          rows: [
            {
              id: 'batch-1',
              status: world.batchStatus,
              created_at: CREATED_AT,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('as other_batch')) {
        return {
          rows: world.created ?? [],
          rowCount: (world.created ?? []).length,
        };
      }
      if (sql.includes('select distinct manager_id::text as manager_id')) {
        return {
          rows: world.managers ?? [],
          rowCount: (world.managers ?? []).length,
        };
      }
      if (sql.includes('with t as (')) {
        return { rows: world.uses ?? [], rowCount: (world.uses ?? []).length };
      }
      if (sql.includes("set status = 'undone'")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('insert into public.audit_log')) {
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`unclassified query: ${sql}`);
    }),
  };
  const withTransaction = jest.fn(
    (work: (client: PoolClient) => Promise<unknown>) =>
      work(tx as unknown as PoolClient),
  );
  const pg = { withTransaction } as unknown as PgPoolFactory;
  return {
    service: new EmployeeImportUndoService(pg),
    calls,
    withTransaction,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  (removeInTx as unknown as jest.Mock).mockResolvedValue(undefined);
});

describe('EmployeeImportUndoService — undo orchestration', () => {
  it('removes each invited target inside one locked transaction, then marks the batch undone and audits', async () => {
    const { service, calls } = build({
      batchStatus: 'done',
      created: [
        {
          user_id: 'u-new',
          name: 'New',
          status: 'invited',
          was_reactivated: false,
          other_batch: false,
        },
        {
          user_id: 'u-rep',
          name: 'Manager',
          status: 'invited',
          was_reactivated: false,
          other_batch: false,
        },
      ],
      managers: [{ manager_id: 'u-rep' }],
    });

    const result = await service.undo(user, 'batch-1');

    expect(result).toEqual({ batchId: 'batch-1', removed: 2 });
    expect(calls[0].sql).toContain('attendance_lock_tenant');
    expect(removeInTx).toHaveBeenCalledTimes(2);
    expect((removeInTx as unknown as jest.Mock).mock.calls[0][1]).toMatchObject(
      {
        actorUserId: 'admin-1',
        tenantId: 'tenant-A',
        memberUserId: 'u-new',
        caller: user,
        via: 'import_undo',
        skipApprovalDiff: true,
      },
    );
    expect((removeInTx as unknown as jest.Mock).mock.calls[1][1]).toMatchObject(
      { memberUserId: 'u-rep', skipApprovalDiff: false },
    );
    const undone = calls.find((c) => c.sql.includes("set status = 'undone'"));
    expect(undone?.params).toEqual(['batch-1', 'admin-1']);
    const audit = calls.find((c) =>
      c.sql.includes('insert into public.audit_log'),
    );
    expect(audit?.params?.[2]).toBe('member.import_undo');
    expect(JSON.parse(String(audit?.params?.[3]))).toEqual({
      batch_id: 'batch-1',
      removed_count: 2,
    });
  });

  it('refuses a running batch before removing anyone or writing anything', async () => {
    const { service, calls } = build({ batchStatus: 'running' });

    const err = await service.undo(user, 'batch-1').catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getResponse()).toMatchObject({
      error_code: 'IMPORT_ALREADY_RUNNING',
    });
    expect(removeInTx).not.toHaveBeenCalled();
    expect(calls.some((c) => c.sql.includes("set status = 'undone'"))).toBe(
      false,
    );
    expect(calls.some((c) => c.sql.includes('audit_log'))).toBe(false);
  });

  it('handles an empty plan: marks the batch undone and audits zero removed', async () => {
    const { service, calls } = build({
      batchStatus: 'done',
      created: [
        {
          user_id: 'u-removed',
          name: 'Gone',
          status: 'removed',
          was_reactivated: false,
          other_batch: false,
        },
      ],
    });

    await expect(service.undo(user, 'batch-1')).resolves.toEqual({
      batchId: 'batch-1',
      removed: 0,
    });
    expect(removeInTx).not.toHaveBeenCalled();
    const audit = calls.find((c) =>
      c.sql.includes('insert into public.audit_log'),
    );
    expect(JSON.parse(String(audit?.params?.[3]))).toEqual({
      batch_id: 'batch-1',
      removed_count: 0,
    });
  });

  it('propagates a blocker from the plan without undoing or auditing', async () => {
    const { service, calls } = build({
      batchStatus: 'done',
      created: [
        {
          user_id: 'u-active',
          name: 'Active',
          status: 'active',
          was_reactivated: false,
          other_batch: false,
        },
      ],
    });

    await expect(service.undo(user, 'batch-1')).rejects.toMatchObject({
      status: 409,
    });
    expect(removeInTx).not.toHaveBeenCalled();
    expect(calls.some((c) => c.sql.includes("set status = 'undone'"))).toBe(
      false,
    );
  });

  it('propagates a removal failure and does not mark the batch undone', async () => {
    (removeInTx as unknown as jest.Mock).mockRejectedValueOnce(
      new Error('remove failed'),
    );
    const { service, calls } = build({
      batchStatus: 'done',
      created: [
        {
          user_id: 'u-1',
          name: 'Asha',
          status: 'invited',
          was_reactivated: false,
          other_batch: false,
        },
      ],
    });

    await expect(service.undo(user, 'batch-1')).rejects.toThrow(
      'remove failed',
    );
    expect(calls.some((c) => c.sql.includes("set status = 'undone'"))).toBe(
      false,
    );
  });

  it('refuses a caller with no company before opening a transaction', async () => {
    const { service, withTransaction } = build({ batchStatus: 'done' });

    await expect(
      service.undo({ ...user, tenantId: null }, 'batch-1'),
    ).rejects.toMatchObject({ status: 400 });
    expect(withTransaction).not.toHaveBeenCalled();
  });
});
