import type { PoolClient } from 'pg';
import { readBatchStatus } from './employee-import-status.read';

const TENANT = 'tenant-1';
const BATCH = 'batch-1';

function fakeTx(data: {
  batch?: {
    id: string;
    status: string;
    file_name: string;
    invite_mode: string;
    total_rows: number;
    created_count: number;
    failed_count: number;
    skipped_count: number;
    finished_at: Date | null;
  }[];
  rows?: {
    row_number: number;
    employee_name: string | null;
    status: string;
    issue: string | null;
    sms_status: string | null;
  }[];
}) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const query = jest.fn(async (sql: string, params: unknown[]) => {
    calls.push({ sql, params });
    if (sql.includes('employee_import_batches')) {
      return { rows: data.batch ?? [] };
    }
    if (sql.includes('employee_import_rows')) {
      return { rows: data.rows ?? [] };
    }
    throw new Error(`Unexpected statement: ${sql}`);
  });
  return { tx: { query } as unknown as PoolClient, query, calls };
}

describe('readBatchStatus (employee import)', () => {
  it("returns null for an unknown batch or another company's batch and does not read rows", async () => {
    const { tx, calls } = fakeTx({ batch: [] });
    await expect(readBatchStatus(tx, TENANT, BATCH)).resolves.toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0].params).toEqual([BATCH, TENANT]);
  });

  it('scopes both queries by tenant and maps the batch with its row outcomes', async () => {
    const finished = new Date('2026-12-05T10:30:00.000Z');
    const { tx, calls } = fakeTx({
      batch: [
        {
          id: BATCH,
          status: 'done',
          file_name: 'team.xlsx',
          invite_mode: 'now',
          total_rows: 3,
          created_count: 1,
          failed_count: 1,
          skipped_count: 1,
          finished_at: finished,
        },
      ],
      rows: [
        {
          row_number: 2,
          employee_name: 'Asha Rao',
          status: 'created',
          issue: null,
          sms_status: 'sent',
        },
        {
          row_number: 3,
          employee_name: 'Ravi',
          status: 'failed',
          issue: 'Mobile is invalid.',
          sms_status: null,
        },
      ],
    });

    const status = await readBatchStatus(tx, TENANT, BATCH);
    expect(status).toEqual({
      batchId: BATCH,
      status: 'done',
      fileName: 'team.xlsx',
      inviteMode: 'now',
      total: 3,
      created: 1,
      failed: 1,
      skipped: 1,
      finishedAt: '2026-12-05T10:30:00.000Z',
      rows: [
        {
          rowNumber: 2,
          name: 'Asha Rao',
          status: 'created',
          issue: null,
          smsStatus: 'sent',
        },
        {
          rowNumber: 3,
          name: 'Ravi',
          status: 'failed',
          issue: 'Mobile is invalid.',
          smsStatus: null,
        },
      ],
    });
    expect(calls).toHaveLength(2);
    expect(calls[0].params).toEqual([BATCH, TENANT]);
    expect(calls[1].params).toEqual([BATCH, TENANT]);
  });

  it('keeps a null finish time for a still-running batch and an empty row list', async () => {
    const { tx } = fakeTx({
      batch: [
        {
          id: BATCH,
          status: 'running',
          file_name: 'empty.csv',
          invite_mode: 'later',
          total_rows: 0,
          created_count: 0,
          failed_count: 0,
          skipped_count: 0,
          finished_at: null,
        },
      ],
      rows: [],
    });
    const status = await readBatchStatus(tx, TENANT, BATCH);
    expect(status).toMatchObject({
      status: 'running',
      inviteMode: 'later',
      finishedAt: null,
      rows: [],
    });
  });

  it('propagates a database failure on the rows query', async () => {
    const query = jest
      .fn()
      .mockResolvedValueOnce({
        rows: [
          {
            id: BATCH,
            status: 'done',
            file_name: 'team.xlsx',
            invite_mode: 'now',
            total_rows: 1,
            created_count: 1,
            failed_count: 0,
            skipped_count: 0,
            finished_at: null,
          },
        ],
      })
      .mockRejectedValueOnce(new Error('rows query failed'));
    const tx = { query } as unknown as PoolClient;
    await expect(readBatchStatus(tx, TENANT, BATCH)).rejects.toThrow(
      'rows query failed',
    );
  });
});
