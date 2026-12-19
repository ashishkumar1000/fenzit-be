import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { PayrollPfConfigService } from './pf-config.service';

/**
 * PayrollPfConfigService.list(): dated PF switch revisions oldest-first for
 * the caller's tenant, a failed read a 500, an absent tenant a 400 before
 * any query, and no rows an empty list.
 */
const user: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-A',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

function setup(result: { data: unknown; error: unknown }) {
  const eq = jest.fn();
  const order = jest.fn();
  const qb: Record<string, unknown> = {};
  qb['select'] = jest.fn(() => qb);
  qb['eq'] = jest.fn((col: string, val: unknown) => {
    eq(col, val);
    return qb;
  });
  qb['order'] = jest.fn((col: string, opt: unknown) => {
    order(col, opt);
    return qb;
  });
  qb['then'] = (
    resolve: (v: unknown) => unknown,
    reject: (e: unknown) => unknown,
  ) => Promise.resolve(result).then(resolve, reject);
  const from = jest.fn((table: string) => {
    if (table !== 'payroll_pf_config') {
      throw new Error(`unexpected table ${table}`);
    }
    return qb;
  });
  const factory = { createAdmin: jest.fn(() => ({ from })) };
  return {
    service: new PayrollPfConfigService(factory as never),
    from,
    eq,
    order,
  };
}

describe('PayrollPfConfigService.list', () => {
  it('returns the dated revisions oldest-first for the caller tenant', async () => {
    const { service, eq, order } = setup({
      data: [
        {
          effective_from: '2026-04-01',
          covered: true,
          updated_at: '2026-04-01T00:00:00Z',
        },
        {
          effective_from: '2026-10-01',
          covered: false,
          updated_at: '2026-10-01T00:00:00Z',
        },
      ],
      error: null,
    });
    await expect(service.list(user)).resolves.toEqual([
      {
        effectiveFrom: '2026-04-01',
        covered: true,
        updatedAt: '2026-04-01T00:00:00Z',
      },
      {
        effectiveFrom: '2026-10-01',
        covered: false,
        updatedAt: '2026-10-01T00:00:00Z',
      },
    ]);
    expect(eq).toHaveBeenCalledWith('tenant_id', 'tenant-A');
    expect(order).toHaveBeenCalledWith('effective_from', { ascending: true });
  });

  it('answers an empty list when no revision is stored', async () => {
    const { service } = setup({ data: null, error: null });
    await expect(service.list(user)).resolves.toEqual([]);
  });

  it('turns a failed list read into a 500 without DB text', async () => {
    const { service } = setup({
      data: null,
      error: { message: 'db exploded' },
    });
    await expect(service.list(user)).rejects.toMatchObject({
      status: 500,
      response: { message: 'Failed to load the PF config' },
    });
  });

  it('refuses a caller with no company before querying', async () => {
    const { service, from } = setup({ data: [], error: null });
    await expect(
      service.list({ ...user, tenantId: null } as never),
    ).rejects.toMatchObject({ status: 400 });
    expect(from).not.toHaveBeenCalled();
  });
});
