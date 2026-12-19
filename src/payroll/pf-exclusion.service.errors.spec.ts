import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { PayrollPfExclusionService } from './pf-exclusion.service';

/**
 * PayrollPfExclusionService failure branches: a failed membership probe and
 * a failed exclusion-row read both answer 500 with plain copy, never false
 * or 404.
 */
const user: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-A',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

function setup(opts: {
  membership?: { data: unknown; error: unknown };
  exclusionRow?: { data: unknown; error: unknown };
}) {
  const from = jest.fn((table: string) => {
    const result =
      table === 'memberships'
        ? (opts.membership ?? {
            data: {
              id: 'm1',
              uan_number: '101234567890',
              pf_account_number: 'PY/ABC/12345/000',
            },
            error: null,
          })
        : table === 'payroll_pf_exclusions'
          ? (opts.exclusionRow ?? { data: null, error: null })
          : null;
    if (result === null) throw new Error(`unexpected table ${table}`);
    const qb: Record<string, unknown> = {};
    qb['select'] = jest.fn(() => qb);
    qb['eq'] = jest.fn(() => qb);
    qb['maybeSingle'] = jest.fn(() => Promise.resolve(result));
    return qb;
  });
  const factory = { createAdmin: jest.fn(() => ({ from })) };
  return new PayrollPfExclusionService(factory as never);
}

describe('PayrollPfExclusionService — read failures', () => {
  it('turns a failed membership probe into a 500', async () => {
    const service = setup({
      membership: { data: null, error: { message: 'down' } },
    });
    await expect(service.read(user, 'u1')).rejects.toMatchObject({
      status: 500,
      response: { message: 'Failed to load the PF exclusion' },
    });
  });

  it('turns a failed exclusion-row read into a 500', async () => {
    const service = setup({
      exclusionRow: { data: null, error: { message: 'down' } },
    });
    await expect(service.read(user, 'u1')).rejects.toMatchObject({
      status: 500,
      response: { message: 'Failed to load the PF exclusion' },
    });
  });
});
