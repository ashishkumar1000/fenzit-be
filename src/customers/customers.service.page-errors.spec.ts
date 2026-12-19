import { InternalServerErrorException } from '@nestjs/common';
import { CustomersService } from './customers.service';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';

const OWNER: RequestUser = {
  userId: 'owner-uuid',
  tenantId: 'tenant-uuid',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

type Result = { data?: unknown; error?: unknown; count?: number | null };

/** Minimal customers_overview stub: list=select('*'), stats=select('job_count'), recount=select('id'). */
function makePageService(results: {
  list: Result;
  stats?: Result;
  recount?: Result;
}) {
  const rangeCalls: Array<[number, number]> = [];
  const from = jest.fn((table: string) => {
    if (table !== 'customers_overview') {
      throw new Error(`unexpected table ${table}`);
    }
    return {
      select: jest.fn((columns: string) => {
        const result =
          columns === '*'
            ? results.list
            : columns === 'job_count'
              ? (results.stats ?? { data: [], error: null })
              : (results.recount ?? { data: null, error: null });
        const node: Record<string, unknown> = {};
        for (const method of ['eq', 'or', 'gte', 'order']) {
          node[method] = jest.fn(() => node);
        }
        node['range'] = jest.fn((fromRow: number, toRow: number) => {
          rangeCalls.push([fromRow, toRow]);
          return Promise.resolve(result);
        });
        node['then'] = (
          resolve: (v: Result) => void,
          reject?: (e: unknown) => unknown,
        ) => Promise.resolve(result).then(resolve, reject);
        return node;
      }),
    };
  });
  const factory = {
    createAdmin: jest.fn(() => ({ from })),
  } as unknown as SupabaseClientFactory;
  return { service: new CustomersService(factory), rangeCalls };
}

describe('CustomersService.getCustomersPage — error paths', () => {
  it('maps a recount failure on PGRST103 to 500', async () => {
    const { service } = makePageService({
      list: { data: null, error: { code: 'PGRST103' } },
      recount: { data: null, error: { message: 'recount failed' } },
    });
    await expect(
      service.getCustomersPage(OWNER, { page: 9 }),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('maps a list query failure to 500', async () => {
    const { service } = makePageService({
      list: { data: null, error: { code: '08006', message: 'down' } },
    });
    await expect(service.getCustomersPage(OWNER, {})).rejects.toBeInstanceOf(
      InternalServerErrorException,
    );
  });

  it('maps a stats read failure to 500', async () => {
    const { service } = makePageService({
      list: { data: [], error: null, count: 0 },
      stats: { data: null, error: { message: 'stats failed' } },
    });
    await expect(service.getCustomersPage(OWNER, {})).rejects.toBeInstanceOf(
      InternalServerErrorException,
    );
  });

  it('uses the requested page and pageSize for the range window', async () => {
    const { service, rangeCalls } = makePageService({
      list: { data: [], error: null, count: 0 },
    });
    const page = await service.getCustomersPage(OWNER, {
      page: 3,
      pageSize: 25,
    });
    expect(rangeCalls[0]).toEqual([50, 74]);
    expect(page.page).toBe(3);
    expect(page.pageSize).toBe(25);
  });

  it('defaults a null count and null rows to an empty page with very little data', async () => {
    const { service } = makePageService({
      list: { data: null, error: null, count: null },
      stats: { data: null, error: null },
    });
    const page = await service.getCustomersPage(OWNER, {});
    expect(page).toMatchObject({
      data: [],
      total: 0,
      pages: 1,
      stats: { total: 0, new: 0, single: 0, repeat: 0 },
    });
  });

  it('defaults missing bucket rows to zero counts', async () => {
    const { service } = makePageService({
      list: { data: [], error: null, count: 0 },
      stats: { data: undefined, error: null },
    });
    const page = await service.getCustomersPage(OWNER, {});
    expect(page.stats).toEqual({ total: 0, new: 0, single: 0, repeat: 0 });
  });
});

describe('CustomersService.findOrCreateByPhone generic insert failure', () => {
  it('maps a non-race insert failure to 500 with the create message', async () => {
    const maybeSingle = jest
      .fn()
      .mockResolvedValue({ data: null, error: null });
    const eq3 = jest.fn().mockReturnValue({ maybeSingle });
    const eq2 = jest.fn().mockReturnValue({ eq: eq3 });
    const eq1 = jest.fn().mockReturnValue({ eq: eq2 });
    const selectLookup = jest.fn().mockReturnValue({ eq: eq1 });
    const single = jest.fn().mockResolvedValue({
      data: null,
      error: { code: '08006', message: 'down' },
    });
    const selectInsert = jest.fn().mockReturnValue({ single });
    const insert = jest.fn().mockReturnValue({ select: selectInsert });
    const from = jest.fn().mockReturnValue({ select: selectLookup, insert });
    const factory = {
      createAdmin: jest.fn(() => ({ from })),
    } as unknown as SupabaseClientFactory;
    const service = new CustomersService(factory);

    const error = await service
      .findOrCreateByPhone(OWNER, {
        name: 'Asha',
        countryCode: '+91',
        phoneNumber: '9876543210',
      })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as InternalServerErrorException).getResponse()).toMatchObject(
      { message: 'Failed to create customer' },
    );
  });
});
