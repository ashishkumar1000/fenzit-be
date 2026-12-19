import type { PoolClient } from 'pg';
import { insertBatchAudit, insertImportSummary } from './employee-import-audit';

function fakeTx(rowCount: number) {
  const query = jest.fn(async (sql: string) => {
    if (
      !sql.includes('insert into public.audit_log') ||
      !sql.includes('from public.users u') ||
      !sql.includes('not u.disabled') ||
      !sql.includes('m.tenant_id = $2') ||
      !sql.includes("m.status = 'active'")
    ) {
      throw new Error(`Unexpected statement: ${sql}`);
    }
    return { rowCount, rows: [] };
  });
  return { tx: { query } as unknown as PoolClient, query };
}

describe('employee import audit', () => {
  it('writes one member.import summary with the batch id and counts, no target user', async () => {
    const { tx, query } = fakeTx(1);
    const counts = {
      total_rows: 5,
      created_count: 3,
      failed_count: 1,
      skipped_count: 1,
    };
    await expect(
      insertImportSummary(tx, {
        userId: 'admin-1',
        tenantId: 'tenant-1',
        batchId: 'batch-1',
        counts,
      }),
    ).resolves.toBe(true);

    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('target_user_id');
    expect(sql).toContain('not u.disabled');
    expect(sql).toContain('m.tenant_id = $2');
    expect(sql).toContain("m.status = 'active'");
    expect(params.slice(0, 3)).toEqual([
      'admin-1',
      'tenant-1',
      'member.import',
    ]);
    expect(JSON.parse(params[3])).toEqual({
      batch_id: 'batch-1',
      ...counts,
    });
  });

  it.each([
    [1, true],
    [0, false],
  ])(
    'returns %s row written as %s (guard refused a disabled or departed actor)',
    async (rowCount, expected) => {
      const { tx } = fakeTx(rowCount);
      await expect(
        insertImportSummary(tx, {
          userId: 'admin-1',
          tenantId: 'tenant-1',
          batchId: 'batch-1',
          counts: {
            total_rows: 0,
            created_count: 0,
            failed_count: 0,
            skipped_count: 0,
          },
        }),
      ).resolves.toBe(expected);
    },
  );

  it('passes a custom action and details through insertBatchAudit', async () => {
    const { tx, query } = fakeTx(1);
    await expect(
      insertBatchAudit(tx, {
        userId: 'admin-1',
        tenantId: 'tenant-2',
        action: 'member.import_undo',
        details: { batch_id: 'batch-2', removed: 4 },
      }),
    ).resolves.toBe(true);

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('m.tenant_id = $2');
    expect(params.slice(0, 3)).toEqual([
      'admin-1',
      'tenant-2',
      'member.import_undo',
    ]);
    expect(JSON.parse(params[3])).toEqual({
      batch_id: 'batch-2',
      removed: 4,
    });
  });

  it('returns false when the guarded insert writes no row', async () => {
    const { tx } = fakeTx(0);
    await expect(
      insertBatchAudit(tx, {
        userId: 'admin-1',
        tenantId: 'tenant-1',
        action: 'member.import',
        details: {},
      }),
    ).resolves.toBe(false);
  });
});
