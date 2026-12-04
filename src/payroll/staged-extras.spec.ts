import { HttpException } from '@nestjs/common';
import {
  countStagedExtras,
  countStagedExtrasNotInLastRun,
} from './staged-extras';

const txWith = (rows: unknown[]) => ({
  query: jest.fn().mockResolvedValue({ rows }),
});

describe('countStagedExtras (28-11)', () => {
  it('returns the month’s staged count, tenant-scoped', async () => {
    const tx = txWith([{ n: 3 }]);
    await expect(
      countStagedExtras(
        tx as never,
        'tenant-1',
        '2026-12',
        'Failed to load the payroll month status',
      ),
    ).resolves.toBe(3);
    expect(tx.query).toHaveBeenCalledWith(expect.any(String), [
      'tenant-1',
      '2026-12',
    ]);
    const sql = String(tx.query.mock.calls[0][0]);
    expect(sql).toContain("status = 'staged'");
    expect(sql).toContain('tenant_id = $1::uuid');
    expect(sql).toContain('month = $2');
  });

  it('fails closed on an empty or malformed result', async () => {
    for (const rows of [[], [{}], [{ n: '2' }], [{ n: 1.5 }]]) {
      const tx = txWith(rows);
      const err = (await countStagedExtras(
        tx as never,
        'tenant-1',
        '2026-12',
        'Failed to load the payroll month status',
      ).catch((e: unknown) => e)) as HttpException;
      expect(err.getStatus()).toBe(500);
    }
  });

  it('answers the caller’s message on a query failure', async () => {
    const tx = { query: jest.fn().mockRejectedValue(new Error('down')) };
    const err = (await countStagedExtras(
      tx as never,
      'tenant-1',
      '2026-12',
      'Failed to lock the payroll month',
    ).catch((e: unknown) => e)) as HttpException;
    expect(err.getStatus()).toBe(500);
    expect((err.getResponse() as Record<string, unknown>)['message']).toBe(
      'Failed to lock the payroll month',
    );
  });
});

describe('countStagedExtrasNotInLastRun (28-15)', () => {
  const run = (tx: unknown) =>
    countStagedExtrasNotInLastRun(
      tx as never,
      'tenant-1',
      '2026-12',
      'Failed to load the payroll month status',
    );

  it('counts the month’s staged lines created after its last completed run, tenant-scoped', async () => {
    const tx = txWith([{ n: 2 }]);
    await expect(run(tx)).resolves.toBe(2);
    expect(tx.query).toHaveBeenCalledWith(expect.any(String), [
      'tenant-1',
      '2026-12',
    ]);
    const sql = String(tx.query.mock.calls[0][0]);
    expect(sql).toContain("status = 'completed'");
    expect(sql).toContain('max(finished_at)');
    expect(sql).toContain("l.status = 'staged'");
    expect(sql).toContain('l.created_at > last_run.at');
    // A month with no completed run counts nothing.
    expect(sql).toContain('last_run.at is not null');
    expect(sql).toContain('tenant_id = $1::uuid');
    expect(sql).toContain('month = $2');
  });

  it('fails closed on an empty or malformed result', async () => {
    for (const rows of [[], [{}], [{ n: '2' }], [{ n: -1 }], [{ n: 1.5 }]]) {
      await expect(run(txWith(rows))).rejects.toBeInstanceOf(HttpException);
    }
  });

  it('fails closed when the read throws', async () => {
    const tx = { query: jest.fn().mockRejectedValue(new Error('db down')) };
    await expect(run(tx)).rejects.toBeInstanceOf(HttpException);
  });
});
