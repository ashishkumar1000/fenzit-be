import { HttpException } from '@nestjs/common';
import { countStagedExtras } from './staged-extras';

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
