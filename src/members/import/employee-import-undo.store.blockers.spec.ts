import { ConflictException, NotFoundException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { markBatchUndone, planUndo } from './employee-import-undo.store';

const CREATED_AT = new Date('2026-12-01T10:00:00.000Z');

interface CreatedRow {
  user_id: string;
  name: string;
  status: string;
  was_reactivated: boolean;
  other_batch: boolean;
}

const createdRow = (over: Partial<CreatedRow> = {}): CreatedRow => ({
  user_id: 'user-1',
  name: 'Asha',
  status: 'invited',
  was_reactivated: false,
  other_batch: false,
  ...over,
});

function fakeTx(opts: {
  batch?: { id: string; status: string; created_at: Date } | null;
  created?: CreatedRow[];
  managers?: Array<{ manager_id: string }>;
  uses?: Array<{ user_id: string; reason: string }>;
}) {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const tx = {
    query: jest.fn((sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (sql.includes('select id::text as id, status, created_at')) {
        const rows = opts.batch ? [opts.batch] : [];
        return { rows, rowCount: rows.length };
      }
      if (sql.includes('as other_batch')) {
        return {
          rows: opts.created ?? [],
          rowCount: (opts.created ?? []).length,
        };
      }
      if (sql.includes('select distinct manager_id::text as manager_id')) {
        const rows = opts.managers ?? [];
        return { rows, rowCount: rows.length };
      }
      if (sql.includes('with t as (')) {
        const rows = opts.uses ?? [];
        return { rows, rowCount: rows.length };
      }
      if (sql.includes("set status = 'undone'")) {
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`unclassified query: ${sql}`);
    }),
  };
  return { tx: tx as unknown as PoolClient, calls };
}

describe('planUndo — batch guards', () => {
  it('answers 404 when the batch is not this company (or does not exist)', async () => {
    const { tx } = fakeTx({ batch: null });

    const err = await planUndo(tx, 'tenant-A', 'batch-1').catch(
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(NotFoundException);
    expect((err as NotFoundException).getResponse()).toMatchObject({
      error_code: 'RESOURCE_NOT_FOUND',
      message: 'Not found',
    });
  });

  it('refuses an already undone batch with 409 IMPORT_ALREADY_UNDONE', async () => {
    const { tx } = fakeTx({
      batch: { id: 'batch-1', status: 'undone', created_at: CREATED_AT },
    });

    const err = await planUndo(tx, 'tenant-A', 'batch-1').catch(
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getResponse()).toMatchObject({
      error_code: 'IMPORT_ALREADY_UNDONE',
      message: 'This import has already been reversed.',
    });
  });

  it('refuses a running batch with 409 IMPORT_ALREADY_RUNNING before reading rows', async () => {
    const { tx, calls } = fakeTx({
      batch: { id: 'batch-1', status: 'running', created_at: CREATED_AT },
    });

    const err = await planUndo(tx, 'tenant-A', 'batch-1').catch(
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getResponse()).toMatchObject({
      error_code: 'IMPORT_ALREADY_RUNNING',
    });
    expect(calls).toHaveLength(1);
  });
});

describe('planUndo — blockers and plans', () => {
  const batch = { id: 'batch-1', status: 'done', created_at: CREATED_AT };

  it('returns the invited members to remove, with reports flag and use-since values', async () => {
    const { tx, calls } = fakeTx({
      batch,
      created: [
        createdRow({ user_id: 'u-fresh', name: 'Fresh' }),
        createdRow({
          user_id: 'u-react',
          name: 'Reactivated',
          was_reactivated: true,
        }),
      ],
      managers: [{ manager_id: 'u-react' }],
      uses: [],
    });

    const plan = await planUndo(tx, 'tenant-A', 'batch-1');

    expect(plan).toEqual({
      batchId: 'batch-1',
      toRemove: [
        {
          userId: 'u-fresh',
          name: 'Fresh',
          wasReactivated: false,
          hasReports: false,
        },
        {
          userId: 'u-react',
          name: 'Reactivated',
          wasReactivated: true,
          hasReports: true,
        },
      ],
    });
    const batchCall = calls.find((c) =>
      c.sql.includes('select id::text as id, status, created_at'),
    );
    expect(batchCall?.sql).toContain('tenant_id = $2');
    expect(batchCall?.params).toEqual(['batch-1', 'tenant-A']);
    const createdCall = calls.find((c) => c.sql.includes('as other_batch'));
    expect(createdCall?.sql).toContain('r.tenant_id = $2');
    expect(createdCall?.params).toEqual(['batch-1', 'tenant-A']);
    const managerCall = calls.find((c) =>
      c.sql.includes('select distinct manager_id::text as manager_id'),
    );
    expect(managerCall?.sql).toContain('tenant_id = $1');
    expect(managerCall?.params).toEqual(['tenant-A', ['u-fresh', 'u-react']]);
    const uses = calls.find((c) => c.sql.includes('with t as ('));
    expect(uses?.sql).toContain('where tenant_id = $1');
    expect(uses?.params).toEqual([
      'tenant-A',
      ['u-fresh', 'u-react'],
      [null, CREATED_AT],
    ]);
  });

  it('skips rows re-created by a later batch and rows already removed', async () => {
    const { tx, calls } = fakeTx({
      batch,
      created: [
        createdRow({ user_id: 'u-other', other_batch: true }),
        createdRow({ user_id: 'u-removed', status: 'removed' }),
      ],
    });

    const plan = await planUndo(tx, 'tenant-A', 'batch-1');

    expect(plan.toRemove).toEqual([]);
    expect(
      calls.some((c) => c.sql.includes('select distinct manager_id')),
    ).toBe(false);
    expect(calls.some((c) => c.sql.includes('with t as ('))).toBe(false);
  });

  it('blocks an active (logged in) member and a changed/disabled one, naming both', async () => {
    const { tx } = fakeTx({
      batch,
      created: [
        createdRow({ user_id: 'u-active', name: 'Active', status: 'active' }),
        createdRow({
          user_id: 'u-parked',
          name: 'Parked',
          status: 'deactivated',
        }),
      ],
    });

    const err = await planUndo(tx, 'tenant-A', 'batch-1').catch(
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getResponse()).toMatchObject({
      error_code: 'IMPORT_UNDO_BLOCKED',
      blockers: [
        { name: 'Active', reason: 'logged_in' },
        { name: 'Parked', reason: 'changed' },
      ],
    });
  });

  it.each(['job', 'attendance', 'payslip', 'salary', 'leave'])(
    'blocks on a %s record and deduplicates the same user+reason',
    async (reason) => {
      const { tx } = fakeTx({
        batch,
        created: [createdRow({ user_id: 'u-1', name: 'Asha' })],
        uses: [
          { user_id: 'u-1', reason },
          { user_id: 'u-1', reason },
        ],
      });

      const err = await planUndo(tx, 'tenant-A', 'batch-1').catch(
        (e: unknown) => e,
      );

      expect((err as ConflictException).getResponse()).toMatchObject({
        error_code: 'IMPORT_UNDO_BLOCKED',
        blockers: [{ name: 'Asha', reason }],
      });
    },
  );

  it('lists the logged-in blocker before the record-use blockers', async () => {
    const { tx } = fakeTx({
      batch,
      created: [
        createdRow({ user_id: 'u-active', name: 'Active', status: 'active' }),
        createdRow({ user_id: 'u-1', name: 'Asha' }),
      ],
      uses: [
        { user_id: 'u-1', reason: 'job' },
        { user_id: 'u-1', reason: 'salary' },
      ],
    });

    const err = await planUndo(tx, 'tenant-A', 'batch-1').catch(
      (e: unknown) => e,
    );

    expect((err as ConflictException).getResponse()).toMatchObject({
      blockers: [
        { name: 'Active', reason: 'logged_in' },
        { name: 'Asha', reason: 'job' },
        { name: 'Asha', reason: 'salary' },
      ],
    });
  });
});

describe('markBatchUndone', () => {
  it('sets status undone with the actor and time', async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const tx = {
      query: jest.fn((sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        return { rows: [], rowCount: 1 };
      }),
    } as unknown as PoolClient;

    await markBatchUndone(tx, 'batch-1', 'admin-1');

    expect(calls[0].sql).toContain("status = 'undone'");
    expect(calls[0].sql).toContain('undone_at = now()');
    expect(calls[0].params).toEqual(['batch-1', 'admin-1']);
  });
});
