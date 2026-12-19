import { recoveredAmounts } from './offcycle-run';

/**
 * recoveredAmounts failure path: a failed payslip read is logged and
 * surfaced as a plain 500 ('Failed to load the extra payments') so the run
 * stops rather than reporting recoveries as unread or zero.
 */
describe('recoveredAmounts — failed payslip read', () => {
  it('logs and throws a 500 when the payslip query fails', async () => {
    const from = jest.fn((table: string) => {
      if (table !== 'payroll_payslips') {
        throw new Error(`unexpected table ${table}`);
      }
      const qb: Record<string, unknown> = {};
      qb['select'] = jest.fn(() => qb);
      qb['eq'] = jest.fn(() => qb);
      qb['in'] = jest.fn(() => qb);
      qb['then'] = (
        resolve: (v: unknown) => unknown,
        reject: (e: unknown) => unknown,
      ) =>
        Promise.resolve({ data: null, error: { message: 'db down' } }).then(
          resolve,
          reject,
        );
      return qb;
    });
    const logger = { error: jest.fn() };
    await expect(
      recoveredAmounts({ from } as never, logger as never, 'tenant-1', [
        {
          id: 'l1',
          membershipId: 'm1',
          month: '2026-10',
          amount: -100,
          status: 'applied',
        },
      ]),
    ).rejects.toMatchObject({
      status: 500,
      response: { message: 'Failed to load the extra payments' },
    });
    expect(logger.error).toHaveBeenCalledWith(
      'Failed to read the payslip recovery lines:',
      { error: { message: 'db down' } },
    );
  });
});
