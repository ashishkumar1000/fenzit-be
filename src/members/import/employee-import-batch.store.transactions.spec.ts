import type { PoolClient } from 'pg';
import type { ParsedRow } from './employee-import.parse';
import {
  batchByKey,
  createBatchInTx,
  interruptBatch,
  staleRunningBatchIds,
} from './employee-import-batch.store';

type Result = { rows?: unknown[]; rowCount?: number };

function txWith(handler: (sql: string, params: unknown[]) => Result) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const query = jest.fn((sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    return handler(sql, params);
  });
  return { tx: { query } as unknown as PoolClient, calls, query };
}

const row = (n: number, fullName: string, mobile: string): ParsedRow => ({
  rowNumber: n,
  numericColumns: [],
  values: { fullName, mobile },
});

function snapshotTx(
  inserts: Result = { rows: [{ id: 'batch-1' }], rowCount: 1 },
) {
  return txWith((sql, params) => {
    if (sql.includes('from public.attendance_offices')) {
      return { rows: [{ id: 'off-1', name: 'HQ' }], rowCount: 1 };
    }
    if (sql.includes('from public.skills where is_active')) return { rows: [] };
    if (sql.includes('from public.memberships m')) return { rows: [] };
    if (sql.includes('where u.country_code')) return { rows: [] };
    if (sql.includes('insert into public.employee_import_batches')) {
      return inserts;
    }
    if (sql.includes('insert into public.employee_import_rows')) {
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`unclassified query: ${sql} ${JSON.stringify(params)}`);
  });
}

describe('createBatchInTx — one transaction, re-checked rows', () => {
  const base = {
    tenantId: 'tenant-A',
    userId: 'admin-1',
    fileName: 'team.xlsx',
    idempotencyKey: 'idem-1',
    requestHash: 'hash-1',
    today: '2026-12-05',
  };

  it('stores the batch counts and one row per planned row, pending rows only in the run', async () => {
    const { tx, calls } = snapshotTx();

    const created = await createBatchInTx(tx, {
      ...base,
      inviteMode: 'now',
      rows: [row(3, 'Asha Rao', '9111111111'), row(4, '', '')],
    });

    expect(created).toMatchObject({
      batchId: 'batch-1',
      total: 2,
      pending: 1,
      skipped: 1,
    });
    expect(created.pendingRows.map((r) => r.rowNumber)).toEqual([3]);
    const batchInsert = calls.find((c) =>
      c.sql.includes('insert into public.employee_import_batches'),
    );
    expect(batchInsert?.params).toEqual([
      'tenant-A',
      'admin-1',
      'team.xlsx',
      'now',
      2,
      1,
      'idem-1',
      'hash-1',
    ]);
    const rowsInsert = calls.find((c) =>
      c.sql.includes('insert into public.employee_import_rows'),
    );
    expect(rowsInsert?.params).toEqual([
      'batch-1',
      'tenant-A',
      [3, 4],
      ['pending', 'skipped'],
      ['Asha Rao', ''],
      [null, expect.stringContaining('full name')],
      [null, null],
    ]);
  });

  it('starts pending rows as not_sent in later mode, and marks only pending rows', async () => {
    const { tx, calls } = snapshotTx();

    await createBatchInTx(tx, {
      ...base,
      inviteMode: 'later',
      rows: [row(3, 'Asha Rao', '9111111111'), row(4, '', '')],
    });

    const rowsInsert = calls.find((c) =>
      c.sql.includes('insert into public.employee_import_rows'),
    );
    expect(rowsInsert?.params?.[6]).toEqual(['not_sent', null]);
  });

  it('stores an empty plan with zero counts and no rows', async () => {
    const { tx } = snapshotTx();

    const created = await createBatchInTx(tx, {
      ...base,
      inviteMode: 'now',
      rows: [],
    });

    expect(created).toEqual({
      batchId: 'batch-1',
      total: 0,
      pending: 0,
      skipped: 0,
      pendingRows: [],
    });
  });

  it('includes the file phones in the snapshot read', async () => {
    const { tx, calls } = snapshotTx();

    await createBatchInTx(tx, {
      ...base,
      inviteMode: 'now',
      rows: [row(3, 'Asha Rao', '9111111111')],
    });

    const phoneQuery = calls.find((c) =>
      c.sql.includes('where u.country_code'),
    );
    expect(phoneQuery?.params?.[0]).toEqual(['9111111111']);
  });

  it('resolves a row office name through the loaded snapshot', async () => {
    const { tx } = snapshotTx();

    const created = await createBatchInTx(tx, {
      ...base,
      inviteMode: 'now',
      rows: [
        {
          rowNumber: 3,
          numericColumns: [],
          values: { fullName: 'Asha Rao', mobile: '9111111111', office: 'HQ' },
        },
      ],
    });

    expect(created.pendingRows[0].clean.officeId).toBe('off-1');
  });
});

describe('interruptBatch — pending rows fail with the issue', () => {
  it('does nothing and returns false when the batch is not running (or stale check fails)', async () => {
    const { tx, calls } = txWith(() => ({ rowCount: 0, rows: [] }));

    await expect(interruptBatch(tx, 'batch-1', 'Stopped', true)).resolves.toBe(
      false,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].params).toEqual(['batch-1', true]);
  });

  it('marks pending rows failed with the issue, flips pending SMS to not_sent and counts them', async () => {
    const { tx, calls } = txWith((sql) => {
      if (sql.includes("set status = 'interrupted'")) {
        return { rowCount: 1, rows: [{ id: 'batch-1' }] };
      }
      if (sql.includes("set status = 'failed', issue = $2")) {
        return { rowCount: 2, rows: [] };
      }
      return { rowCount: 1, rows: [] };
    });

    await expect(
      interruptBatch(tx, 'batch-1', 'Upload again', false),
    ).resolves.toBe(true);

    expect(calls.some((c) => c.sql.includes("sms_status = 'not_sent'"))).toBe(
      true,
    );
    const failedCount = calls.find((c) =>
      c.sql.includes('failed_count = failed_count + $2'),
    );
    expect(failedCount?.params).toEqual(['batch-1', 2]);
    expect(calls[1].params).toEqual(['batch-1', 'Upload again']);
  });

  it('adds zero when the failed-row update reports no rowCount', async () => {
    const { tx, calls } = txWith((sql) => {
      if (sql.includes("set status = 'interrupted'")) {
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes("set status = 'failed', issue = $2")) {
        return { rowCount: null as unknown as number, rows: [] };
      }
      return { rowCount: 1, rows: [] };
    });

    await interruptBatch(tx, 'batch-1', 'Upload again', false);

    const failedCount = calls.find((c) =>
      c.sql.includes('failed_count = failed_count + $2'),
    );
    expect(failedCount?.params).toEqual(['batch-1', 0]);
  });
});

describe('batch lookups', () => {
  it('staleRunningBatchIds returns the ids as strings', async () => {
    const { tx } = txWith(() => ({
      rows: [{ id: 'b-1' }, { id: 'b-2' }],
      rowCount: 2,
    }));
    await expect(staleRunningBatchIds(tx)).resolves.toEqual(['b-1', 'b-2']);
  });

  it('batchByKey returns the stored batch or null, scoped by tenant and key', async () => {
    const prior = {
      id: 'batch-9',
      total_rows: 5,
      skipped_count: 2,
      request_hash: 'hash-9',
    };
    const found = txWith(() => ({ rows: [prior], rowCount: 1 }));
    await expect(batchByKey(found.tx, 'tenant-A', 'idem-1')).resolves.toEqual(
      prior,
    );
    expect(found.calls[0].params).toEqual(['tenant-A', 'idem-1']);

    const missing = txWith(() => ({ rows: [], rowCount: 0 }));
    await expect(
      batchByKey(missing.tx, 'tenant-A', 'idem-2'),
    ).resolves.toBeNull();
  });
});
