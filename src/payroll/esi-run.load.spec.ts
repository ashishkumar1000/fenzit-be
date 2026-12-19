import { loadEsiRunData } from './esi-run';

/**
 * loadEsiRunData reads the tenant's dated ESI config rows plus the excluded
 * membership ids in two explicitly tenant-scoped reads, resolves the
 * governing revision for the month, and fails loudly when either table
 * cannot be loaded.
 */
const dbRow = (over: Record<string, unknown> = {}) => ({
  effective_from: '2026-01-01',
  covered: true,
  employee_rate: 0.75,
  employer_rate: 3.25,
  wage_ceiling: 21000,
  daily_wage_exemption: 176,
  wage_base: 'basic',
  rounding: 'up',
  updated_at: '2026-01-01T00:00:00Z',
  ...over,
});

function fakeAdmin(results: {
  config: { data: unknown; error: unknown };
  exclusions: { data: unknown; error: unknown };
}) {
  const eqCalls: Record<string, Array<[string, unknown]>> = {
    payroll_esi_config: [],
    payroll_esi_exclusions: [],
  };
  const from = jest.fn((table: string) => {
    const result =
      table === 'payroll_esi_config'
        ? results.config
        : table === 'payroll_esi_exclusions'
          ? results.exclusions
          : null;
    if (result === null) throw new Error(`unexpected table ${table}`);
    const qb: Record<string, unknown> = {};
    qb['select'] = jest.fn(() => qb);
    qb['eq'] = jest.fn((col: string, val: unknown) => {
      eqCalls[table].push([col, val]);
      return qb;
    });
    qb['then'] = (
      resolve: (v: unknown) => unknown,
      reject: (e: unknown) => unknown,
    ) => Promise.resolve(result).then(resolve, reject);
    return qb;
  });
  return { from, eqCalls };
}

describe('loadEsiRunData', () => {
  it('loads the governing revision and the excluded membership ids for the tenant', async () => {
    const admin = fakeAdmin({
      config: {
        data: [
          dbRow({ effective_from: '2025-04-01', covered: false }),
          dbRow(),
        ],
        error: null,
      },
      exclusions: {
        data: [{ membership_id: 'm1' }, { membership_id: 'm2' }],
        error: null,
      },
    });
    const out = await loadEsiRunData(admin as never, 'tenant-1', '2026-10');
    expect(out.config).toMatchObject({
      effectiveFrom: '2026-01-01',
      covered: true,
      employeeRate: '0.7500',
    });
    expect(out.excluded).toEqual(new Set(['m1', 'm2']));
    expect(admin.eqCalls['payroll_esi_config']).toEqual([
      ['tenant_id', 'tenant-1'],
    ]);
    expect(admin.eqCalls['payroll_esi_exclusions']).toEqual([
      ['tenant_id', 'tenant-1'],
      ['excluded', true],
    ]);
  });

  it('treats empty config rows as ESI off with no exclusions', async () => {
    const admin = fakeAdmin({
      config: { data: [], error: null },
      exclusions: { data: null, error: null },
    });
    const out = await loadEsiRunData(admin as never, 'tenant-1', '2026-10');
    expect(out.config).toBeUndefined();
    expect(out.excluded.size).toBe(0);
    expect(admin.eqCalls['payroll_esi_exclusions']).toEqual([
      ['tenant_id', 'tenant-1'],
      ['excluded', true],
    ]);
  });

  it('fails loudly when the config cannot be loaded', async () => {
    const admin = fakeAdmin({
      config: { data: null, error: { message: 'down' } },
      exclusions: { data: [], error: null },
    });
    await expect(
      loadEsiRunData(admin as never, 'tenant-1', '2026-10'),
    ).rejects.toThrow('the ESI config could not be loaded');
  });

  it('fails loudly when the exclusions cannot be loaded', async () => {
    const admin = fakeAdmin({
      config: { data: [dbRow()], error: null },
      exclusions: { data: null, error: { message: 'down' } },
    });
    await expect(
      loadEsiRunData(admin as never, 'tenant-1', '2026-10'),
    ).rejects.toThrow('the ESI exclusions could not be loaded');
  });
});
