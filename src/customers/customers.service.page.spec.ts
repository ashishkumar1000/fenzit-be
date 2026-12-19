import { BadRequestException } from '@nestjs/common';
import { CustomersService } from './customers.service';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import type { CustomersPageQueryDto } from './dto/customers-page-query.dto';

const OWNER: RequestUser = {
  userId: 'owner-uuid',
  tenantId: 'tenant-uuid',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const OVERVIEW_ROW = {
  id: 'customer-uuid',
  name: 'Priya Sharma',
  customer_code: 'CST-007',
  country_code: '+91',
  phone_number: '9876543210',
  address: '12 MG Road',
  city: 'Bengaluru',
  formatted_address: null,
  pincode: '560001',
  latitude: 12.97,
  longitude: 77.59,
  place_id: null,
  address_details: 'Flat 3',
  job_count: 2,
  last_job_date: '2026-09-01T10:00:00Z',
};

type Result = { data?: unknown; error?: unknown; count?: number | null };

interface Builder {
  key: string;
  filters: Array<[string, string, unknown]>;
  orCalls: string[];
  orders: Array<[string, unknown]>;
  rangeArgs?: [number, number];
  columns: string;
  options?: unknown;
}

function makeService(results: {
  list?: Result;
  stats?: Result;
  recount?: Result;
}) {
  const builders: Builder[] = [];
  const from = jest.fn((table: string) => {
    if (table !== 'customers_overview') {
      throw new Error(`unexpected table ${table}`);
    }
    return {
      select: jest.fn((columns: string, options?: unknown) => {
        const key =
          columns === '*'
            ? 'list'
            : columns === 'job_count'
              ? 'stats'
              : columns === 'id'
                ? 'recount'
                : 'unknown';
        const record: Builder = {
          key,
          filters: [],
          orCalls: [],
          orders: [],
          columns,
          options,
        };
        builders.push(record);
        const result = (results[key as keyof typeof results] ?? {
          data: [],
          error: null,
        }) as Result;
        const node: Record<string, unknown> = {};
        for (const method of ['eq', 'or', 'gte']) {
          node[method] = jest.fn((...args: unknown[]) => {
            if (method === 'eq') {
              record.filters.push(['eq', args[0] as string, args[1]]);
            } else if (method === 'gte') {
              record.filters.push(['gte', args[0] as string, args[1]]);
            } else {
              record.orCalls.push(args[0] as string);
            }
            return node;
          });
        }
        node['order'] = jest.fn((column: string, opts: unknown) => {
          record.orders.push([column, opts]);
          return node;
        });
        node['range'] = jest.fn((fromRow: number, toRow: number) => {
          record.rangeArgs = [fromRow, toRow];
          return Promise.resolve(result);
        });
        node['then'] = (
          resolve: (value: Result) => void,
          reject?: (error: unknown) => unknown,
        ) => Promise.resolve(result).then(resolve, reject);
        return node;
      }),
    };
  });
  const factory = {
    createAdmin: jest.fn(() => ({ from })),
  } as unknown as SupabaseClientFactory;
  return { service: new CustomersService(factory), from, builders };
}

describe('CustomersService.getCustomersPage', () => {
  it('refuses a caller with no company before any query', async () => {
    const { service, from } = makeService({});
    await expect(
      service.getCustomersPage({ ...OWNER, tenantId: null }, {}),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(from).not.toHaveBeenCalled();
  });

  it('returns a default page, maps rows and counts the disjoint buckets', async () => {
    const { service, builders } = makeService({
      list: { data: [OVERVIEW_ROW], error: null, count: 1 },
      stats: {
        data: [
          { job_count: 0 },
          { job_count: 1 },
          { job_count: 2 },
          { job_count: 5 },
        ],
        error: null,
      },
    });

    const page = await service.getCustomersPage(OWNER, {});

    expect(page).toEqual({
      data: [
        {
          id: 'customer-uuid',
          name: 'Priya Sharma',
          customerCode: 'CST-007',
          countryCode: '+91',
          phoneNumber: '9876543210',
          address: '12 MG Road',
          city: 'Bengaluru',
          formattedAddress: null,
          pincode: '560001',
          latitude: 12.97,
          longitude: 77.59,
          placeId: null,
          addressDetails: 'Flat 3',
          jobCount: 2,
          lastJobDate: '2026-09-01T10:00:00Z',
        },
      ],
      total: 1,
      page: 1,
      pageSize: 10,
      pages: 1,
      stats: { total: 4, new: 1, single: 1, repeat: 2 },
    });

    const list = builders.find((b) => b.key === 'list')!;
    expect(list.columns).toBe('*');
    expect(list.options).toEqual({ count: 'exact' });
    expect(list.filters).toEqual([['eq', 'tenant_id', 'tenant-uuid']]);
    expect(list.orders).toEqual([
      ['created_at', { ascending: false }],
      ['id', { ascending: false }],
    ]);
    expect(list.rangeArgs).toEqual([0, 9]);
  });

  it('escapes search wildcards and strips PostgREST structural characters', async () => {
    const { service, builders } = makeService({
      list: { data: [], error: null, count: 0 },
    });
    await service.getCustomersPage(OWNER, { search: ' a,b()*%_c ' });
    expect(builders[0].orCalls).toEqual([
      'name.ilike.*ab\\%\\_c*,phone_number.ilike.*ab\\%\\_c*',
    ]);
  });

  it('ignores a search term that becomes empty after sanitising', async () => {
    const { service, builders } = makeService({
      list: { data: [], error: null, count: 0 },
    });
    await service.getCustomersPage(OWNER, { search: ' ,()* ' });
    expect(builders[0].orCalls).toEqual([]);
  });

  it.each([
    ['new', 'eq', 0],
    ['single', 'eq', 1],
    ['repeat', 'gte', 2],
  ])('applies the %s bucket predicate', async (filter, method, value) => {
    const { service, builders } = makeService({
      list: { data: [], error: null, count: 0 },
    });
    await service.getCustomersPage(OWNER, {
      filter: filter as CustomersPageQueryDto['filter'],
    });
    expect(builders[0].filters).toContainEqual([
      'eq',
      'tenant_id',
      'tenant-uuid',
    ]);
    expect(builders[0].filters).toContainEqual([method, 'job_count', value]);
  });

  it('all leaves job_count unfiltered', async () => {
    const { service, builders } = makeService({
      list: { data: [], error: null, count: 0 },
    });
    await service.getCustomersPage(OWNER, { filter: 'all' });
    expect(builders[0].filters).toEqual([['eq', 'tenant_id', 'tenant-uuid']]);
  });

  it.each([
    [
      'created_old',
      [
        ['created_at', { ascending: true }],
        ['id', { ascending: true }],
      ],
    ],
    [
      'name_az',
      [
        ['name', { ascending: true }],
        ['id', { ascending: true }],
      ],
    ],
    [
      'name_za',
      [
        ['name', { ascending: false }],
        ['id', { ascending: false }],
      ],
    ],
    [
      'recent_activity',
      [
        ['last_job_date', { ascending: false, nullsFirst: false }],
        ['id', { ascending: false }],
      ],
    ],
  ])('sorts by %s with an id tiebreak', async (sort, orders) => {
    const { service, builders } = makeService({
      list: { data: [], error: null, count: 0 },
    });
    await service.getCustomersPage(OWNER, {
      sort: sort as CustomersPageQueryDto['sort'],
    });
    expect(builders[0].orders).toEqual(orders);
  });

  it('answers an empty page with the honest total on PGRST103 (past the end)', async () => {
    const { service, builders } = makeService({
      list: { data: null, error: { code: 'PGRST103' } },
      stats: { data: [{ job_count: 1 }], error: null },
      recount: { count: 23, error: null, data: null },
    });

    const page = await service.getCustomersPage(OWNER, {
      page: 5,
      pageSize: 10,
      filter: 'single',
      search: 'priya',
    });

    expect(page).toEqual({
      data: [],
      total: 23,
      page: 5,
      pageSize: 10,
      pages: 3,
      stats: { total: 1, new: 0, single: 1, repeat: 0 },
    });
    const recount = builders.find((b) => b.key === 'recount')!;
    expect(recount.columns).toBe('id');
    expect(recount.options).toEqual({ count: 'exact', head: true });
    expect(recount.filters).toEqual(
      expect.arrayContaining([
        ['eq', 'tenant_id', 'tenant-uuid'],
        ['eq', 'job_count', 1],
      ]),
    );
    expect(recount.orCalls).toEqual([
      'name.ilike.*priya*,phone_number.ilike.*priya*',
    ]);
  });
});
