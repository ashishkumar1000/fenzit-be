import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { SalaryStructuresService } from './salary-structures.service';

jest.mock('../members/write-guard', () => ({
  assertMayEditPay: jest.fn().mockResolvedValue(undefined),
  assertSubjectWritable: jest.fn().mockResolvedValue(undefined),
}));

/**
 * SalaryStructuresService error branches: a failed membership/library read
 * is a 500 (never an empty list or a save), and a generic upsert failure
 * is a 500 with no audit row.
 */
const user: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-A',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};
const BASIC_ID = '11111111-1111-4111-8111-111111111111';

type Result = { data?: unknown; error?: unknown };

function setup(opts: {
  membership?: Result;
  library?: Result;
  existing?: Result;
  upsert?: Result;
}) {
  const rpcCalls: Array<Record<string, unknown>> = [];
  const upserts: unknown[] = [];
  const from = jest.fn((table: string) => {
    if (table === 'memberships') {
      const result = opts.membership ?? {
        data: [{ id: 'm1', user_id: 'u1' }],
        error: null,
      };
      return {
        select: jest.fn(() => {
          const qb: Record<string, unknown> = {};
          qb['eq'] = jest.fn(() => qb);
          qb['maybeSingle'] = jest.fn(() => Promise.resolve(result));
          return qb;
        }),
      };
    }
    if (table === 'salary_components') {
      const result = opts.library ?? {
        data: [{ id: BASIC_ID, name: 'Basic', is_basic: true, active: true }],
        error: null,
      };
      const qb: Record<string, unknown> = {};
      qb['select'] = jest.fn(() => qb);
      qb['eq'] = jest.fn(() => qb);
      qb['then'] = (
        resolve: (v: unknown) => unknown,
        reject: (e: unknown) => unknown,
      ) => Promise.resolve(result).then(resolve, reject);
      return qb;
    }
    if (table === 'salary_structures') {
      const qb: Record<string, unknown> = {};
      let upserted = false;
      qb['select'] = jest.fn(() => qb);
      qb['eq'] = jest.fn(() => qb);
      qb['order'] = jest.fn(() => qb);
      qb['upsert'] = jest.fn((payload: unknown) => {
        upserted = true;
        upserts.push(payload);
        return qb;
      });
      qb['maybeSingle'] = jest.fn(() =>
        Promise.resolve(opts.existing ?? { data: null, error: null }),
      );
      qb['single'] = jest.fn(() =>
        Promise.resolve(opts.upsert ?? { data: null, error: null }),
      );
      qb['then'] = (
        resolve: (v: unknown) => unknown,
        reject: (e: unknown) => unknown,
      ) =>
        Promise.resolve(
          upserted
            ? (opts.upsert ?? { data: null, error: null })
            : (opts.existing ?? { data: null, error: null }),
        ).then(resolve, reject);
      return qb;
    }
    throw new Error(`unexpected table ${table}`);
  });
  const rpc = jest.fn((fn: string, args: Record<string, unknown>) => {
    rpcCalls.push({ fn, ...args });
    return Promise.resolve({ data: null, error: null });
  });
  const factory = { createAdmin: jest.fn(() => ({ from, rpc })) };
  return {
    service: new SalaryStructuresService(factory as never),
    rpcCalls,
    upserts,
  };
}

describe('SalaryStructuresService — failed reads and writes', () => {
  it('turns a failed membership read into a 500', async () => {
    const { service } = setup({
      membership: { data: null, error: { message: 'down' } },
    });
    await expect(service.list(user, 'u1')).rejects.toMatchObject({
      status: 500,
      response: { message: 'Failed to load the salary structures' },
    });
  });

  it('turns a failed library read into a 500', async () => {
    const { service } = setup({
      library: { data: null, error: { message: 'down' } },
    });
    await expect(service.list(user, 'u1')).rejects.toMatchObject({
      status: 500,
      response: { message: 'Failed to load the salary structures' },
    });
  });

  it('turns a failed existing-revision lookup into a 500 and writes nothing', async () => {
    const { service, rpcCalls, upserts } = setup({
      existing: { data: null, error: { message: 'down' } },
    });
    await expect(
      service.save(user, 'u1', {
        effectiveFrom: '2026-09-01',
        lines: [{ componentId: BASIC_ID, amount: '20000.00' }],
      }),
    ).rejects.toMatchObject({
      status: 500,
      response: { message: 'Failed to save the salary structure' },
    });
    expect(rpcCalls).toHaveLength(0);
    expect(upserts).toHaveLength(0);
  });

  it('turns a generic upsert failure into a 500 and audits nothing', async () => {
    const { service, rpcCalls } = setup({
      upsert: { data: null, error: { code: 'XX000', message: 'disk full' } },
    });
    await expect(
      service.save(user, 'u1', {
        effectiveFrom: '2026-09-01',
        lines: [{ componentId: BASIC_ID, amount: '20000.00' }],
      }),
    ).rejects.toMatchObject({
      status: 500,
      response: { message: 'Failed to save the salary structure' },
    });
    expect(rpcCalls).toHaveLength(0);
  });

  it('preview turns a failed membership read into a 500', async () => {
    const { service } = setup({
      membership: { data: null, error: { message: 'down' } },
    });
    await expect(
      service.preview(user, 'u1', { lines: [] }),
    ).rejects.toMatchObject({ status: 500 });
  });
});
