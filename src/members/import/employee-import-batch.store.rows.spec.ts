import type { PoolClient } from 'pg';
import {
  RunStoppedError,
  finishBatch,
  markRowCreated,
  markRowFailed,
  setSmsStatus,
  touchRunning,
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

describe('batch store — guarded row and batch transitions', () => {
  it('RunStoppedError carries its stable name', () => {
    const err = new RunStoppedError();
    expect(err.name).toBe('RunStoppedError');
    expect(err.message).toBe('The import run is no longer running');
  });

  it('touchRunning resolves when the batch is still running, throws RunStoppedError otherwise', async () => {
    const ok = txWith(() => ({ rowCount: 1, rows: [] }));
    await expect(touchRunning(ok.tx, 'batch-1')).resolves.toBeUndefined();
    expect(ok.calls[0].params).toEqual(['batch-1']);

    const stopped = txWith(() => ({ rowCount: 0, rows: [] }));
    await expect(touchRunning(stopped.tx, 'batch-1')).rejects.toBeInstanceOf(
      RunStoppedError,
    );
  });

  it('markRowCreated marks the pending row and bumps created_count only when the row moved', async () => {
    const { tx, calls } = txWith(() => ({ rowCount: 1, rows: [] }));

    await markRowCreated(tx, {
      batchId: 'batch-1',
      rowNumber: 3,
      userId: 'user-1',
      wasReactivated: true,
      smsStatus: 'pending',
    });

    expect(calls[0].params).toEqual(['batch-1', 3, 'user-1', true, 'pending']);
    expect(calls[1].sql).toContain('created_count = created_count + 1');

    const stale = txWith(() => ({ rowCount: 0, rows: [] }));
    await expect(
      markRowCreated(stale.tx, {
        batchId: 'batch-1',
        rowNumber: 3,
        userId: 'user-1',
        wasReactivated: false,
        smsStatus: 'not_sent',
      }),
    ).rejects.toBeInstanceOf(RunStoppedError);
    expect(stale.calls).toHaveLength(1);
  });

  it('markRowFailed counts the failure then marks the pending row, stopping if either missed', async () => {
    const ok = txWith(() => ({ rowCount: 1, rows: [] }));
    await markRowFailed(ok.tx, 'batch-1', 4, 'Bad mobile');
    expect(ok.calls[1].params).toEqual(['batch-1', 4, 'Bad mobile']);

    const staleBatch = txWith(() => ({ rowCount: 0, rows: [] }));
    await expect(
      markRowFailed(staleBatch.tx, 'batch-1', 4, 'Bad mobile'),
    ).rejects.toBeInstanceOf(RunStoppedError);
    expect(staleBatch.calls).toHaveLength(1);

    const staleRow = txWith((sql) =>
      sql.includes("status = 'running'")
        ? { rowCount: 1, rows: [] }
        : { rowCount: 0, rows: [] },
    );
    await expect(
      markRowFailed(staleRow.tx, 'batch-1', 4, 'Bad mobile'),
    ).rejects.toBeInstanceOf(RunStoppedError);
  });

  it('setSmsStatus updates the created row and refreshes the heartbeat', async () => {
    const { tx, calls } = txWith(() => ({ rowCount: 0, rows: [] }));

    await setSmsStatus(tx, 'batch-1', 3, 'failed');

    expect(calls[0].params).toEqual(['batch-1', 3, 'failed']);
    expect(calls[1].sql).toContain('heartbeat_at = now()');
  });

  it('finishBatch returns the counts when the run finished, null when already interrupted', async () => {
    const counts = {
      total_rows: 3,
      created_count: 2,
      failed_count: 1,
      skipped_count: 0,
    };
    const finished = txWith(() => ({ rows: [counts], rowCount: 1 }));
    await expect(finishBatch(finished.tx, 'batch-1')).resolves.toEqual(counts);

    const interrupted = txWith(() => ({ rows: [], rowCount: 0 }));
    await expect(finishBatch(interrupted.tx, 'batch-1')).resolves.toBeNull();
  });
});
