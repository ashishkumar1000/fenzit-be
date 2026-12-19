import { PayrollClock } from './payroll-clock.service';

/**
 * PayrollClock today(): the company-local date comes from the database
 * clock in the tenant's own timezone (so run gates and month status never
 * depend on the server timezone), and a missing/malformed date fails closed
 * with a 500 instead of inventing today.
 */
function setup(query: jest.Mock) {
  const pg = {
    withTransaction: jest.fn((work: (tx: unknown) => unknown) =>
      work({ query }),
    ),
  };
  const clock = new PayrollClock(pg as never);
  return { clock, pg };
}

describe('PayrollClock.today', () => {
  it('returns the tenant-local date from the database clock', async () => {
    const query = jest
      .fn()
      .mockResolvedValue({ rows: [{ today: '2026-12-18' }] });
    const { clock } = setup(query);
    await expect(clock.today('tenant-1')).resolves.toBe('2026-12-18');
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(String(sql)).toContain('now() at time zone t.timezone');
    expect(params).toEqual(['tenant-1']);
  });

  it.each([
    [[]],
    [[{ today: '18-12-2026' }]],
    [[{ today: '' }]],
    [[{ today: '2026-1-1' }]],
  ])(
    'fails closed with a 500 for missing or malformed date %p',
    async (rows) => {
      const query = jest.fn().mockResolvedValue({ rows });
      const { clock } = setup(query);
      await expect(clock.today('tenant-1')).rejects.toMatchObject({
        status: 500,
        response: { message: 'Failed to resolve the company date' },
      });
    },
  );
});
