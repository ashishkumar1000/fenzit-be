import {
  BadRequestException,
  InternalServerErrorException,
} from '@nestjs/common';
import { JobsService } from './jobs.service';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { CustomersService } from '../customers/customers.service';
import { StorageService } from '../storage/storage.service';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import type { JobsPageQueryDto } from './dto/jobs-page-query.dto';

const OWNER: RequestUser = {
  userId: 'owner-uuid',
  tenantId: 'tenant-uuid',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const PAGE_ROW = {
  id: 'job-uuid',
  job_number: 'JB-0001',
  status: 'scheduled',
  priority: 'normal',
  scheduled_start: '2026-09-01T10:00:00Z',
  current_step: null,
  skill_id: 'skill-1',
  skill_name: 'Plumbing',
  technician_id: 'tech-1',
  technician_name: 'Ravi',
  customer_id: 'cust-1',
  customer_name: 'Priya',
  description: 'Fix sink',
  service_location: 'Loc',
  completed_at: null,
  created_at: '2026-08-31T10:00:00Z',
  decided_at: null,
  rejection_reason: null,
  template_version: null,
  template_steps: null,
};

type Result = { data?: unknown; error?: unknown; count?: number | null };

interface Builder {
  kind: 'list' | 'stats' | 'recount';
  filters: Array<[string, string, unknown]>;
  orCalls: string[];
  orders: Array<[string, unknown]>;
  rangeArgs?: [number, number];
}

function makeService(options: {
  list?: Result;
  stats?: Result[];
  recount?: Result;
  statsErrorAt?: number;
}) {
  const builders: Builder[] = [];
  let idSelects = 0;
  const from = jest.fn((table: string) => {
    if (table !== 'jobs_overview') {
      throw new Error(`unexpected table ${table}`);
    }
    return {
      select: jest.fn((columns: string, selectOptions?: unknown) => {
        let kind: Builder['kind'];
        let result: Result;
        if (columns === '*') {
          kind = 'list';
          result = options.list ?? { data: [], error: null, count: 0 };
        } else if (columns === 'id' && selectOptions) {
          idSelects += 1;
          if (idSelects <= 8) {
            kind = 'stats';
            const statsIndex = idSelects - 1;
            result =
              options.statsErrorAt === statsIndex
                ? { data: null, error: { message: 'count failed' } }
                : (options.stats?.[statsIndex] ?? {
                    data: null,
                    error: null,
                    count: 0,
                  });
          } else {
            kind = 'recount';
            result = options.recount ?? { data: null, error: null, count: 0 };
          }
        } else {
          throw new Error(`unexpected select ${columns}`);
        }
        const record: Builder = {
          kind,
          filters: [],
          orCalls: [],
          orders: [],
        };
        builders.push(record);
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
  const service = new JobsService(
    factory,
    {} as CustomersService,
    {} as StorageService,
    {} as PgPoolFactory,
  );
  return { service, builders };
}

describe('JobsService.getJobsPage', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns a default page, maps rows and aggregates the status stats', async () => {
    const counts = [7, 1, 2, 3, 4, 5, 6, 1];
    const { service, builders } = makeService({
      list: { data: [PAGE_ROW], error: null, count: 7 },
      stats: counts.map((count) => ({ data: null, error: null, count })),
    });

    const page = await service.getJobsPage(OWNER, {});

    expect(page).toMatchObject({
      total: 7,
      page: 1,
      pageSize: 10,
      pages: 1,
      stats: {
        total: 7,
        scheduled: 1,
        inProgress: 2,
        pendingApproval: 3,
        completed: 4,
        cancelled: 5,
        rejected: 6,
        completed30d: 1,
      },
    });
    expect(page.data).toHaveLength(1);
    expect(page.data[0]).toMatchObject({
      id: 'job-uuid',
      jobNumber: 'JB-0001',
      skill: { id: 'skill-1', name: 'Plumbing' },
      technician: { id: 'tech-1', name: 'Ravi' },
      customer: { id: 'cust-1', name: 'Priya' },
      workflowTemplate: null,
      currentStepIndex: null,
    });

    const list = builders.find((b) => b.kind === 'list')!;
    expect(list.filters).toEqual([['eq', 'tenant_id', 'tenant-uuid']]);
    expect(list.orders).toEqual([
      ['created_at', { ascending: false }],
      ['id', { ascending: false }],
    ]);
    expect(list.rangeArgs).toEqual([0, 9]);
    expect(builders.filter((b) => b.kind === 'stats')).toHaveLength(8);
  });

  it('applies sanitised search to every searchable column and every filter', async () => {
    const { service, builders } = makeService({ list: { data: [], count: 0 } });
    const query: JobsPageQueryDto = {
      search: '  J-1,(x)*%_  ',
      status: 'scheduled' as never,
      skillId: 'skill-1',
      priority: 'urgent' as never,
      technicianId: 'tech-1',
    };

    await service.getJobsPage(OWNER, query);

    const list = builders.find((b) => b.kind === 'list')!;
    expect(list.orCalls).toEqual([
      'job_number.ilike.*J-1x\\%\\_*,description.ilike.*J-1x\\%\\_*,service_location.ilike.*J-1x\\%\\_*,customer_name.ilike.*J-1x\\%\\_*,technician_name.ilike.*J-1x\\%\\_*,skill_name.ilike.*J-1x\\%\\_*',
    ]);
    expect(list.filters).toEqual(
      expect.arrayContaining([
        ['eq', 'tenant_id', 'tenant-uuid'],
        ['eq', 'status', 'scheduled'],
        ['eq', 'skill_id', 'skill-1'],
        ['eq', 'priority', 'urgent'],
        ['eq', 'technician_id', 'tech-1'],
      ]),
    );
  });

  it('skips the search clause when sanitising leaves an empty term', async () => {
    const { service, builders } = makeService({ list: { data: [], count: 0 } });
    await service.getJobsPage(OWNER, { search: ' ,()* ' });
    expect(builders[0].orCalls).toEqual([]);
  });

  it('sort=soonest orders by scheduled_start ascending with nulls last', async () => {
    const { service, builders } = makeService({ list: { data: [], count: 0 } });
    await service.getJobsPage(OWNER, { sort: 'soonest', pageSize: 25 });
    expect(builders[0].orders).toEqual([
      ['scheduled_start', { ascending: true, nullsFirst: false }],
      ['id', { ascending: true }],
    ]);
    expect(builders[0].rangeArgs).toEqual([0, 24]);
  });

  it('answers an empty page with the honest filtered total on PGRST103', async () => {
    const { service, builders } = makeService({
      list: { data: null, error: { code: 'PGRST103' } },
      recount: { data: null, error: null, count: 23 },
    });

    const page = await service.getJobsPage(OWNER, {
      page: 5,
      status: 'completed' as never,
      skillId: 'skill-1',
    });

    expect(page).toMatchObject({
      data: [],
      total: 23,
      page: 5,
      pageSize: 10,
      pages: 3,
    });
    expect(page.stats.total).toBe(0);
    const recount = builders.find((b) => b.kind === 'recount')!;
    expect(recount.filters).toEqual(
      expect.arrayContaining([
        ['eq', 'tenant_id', 'tenant-uuid'],
        ['eq', 'status', 'completed'],
        ['eq', 'skill_id', 'skill-1'],
      ]),
    );
  });

  it('maps a recount failure on PGRST103 to 500', async () => {
    const { service } = makeService({
      list: { data: null, error: { code: 'PGRST103' } },
      recount: { data: null, error: { message: 'recount failed' } },
    });
    await expect(
      service.getJobsPage(OWNER, { page: 9 }),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('maps a list query failure to 500', async () => {
    const { service } = makeService({
      list: { data: null, error: { code: '08006', message: 'down' } },
    });
    await expect(service.getJobsPage(OWNER, {})).rejects.toBeInstanceOf(
      InternalServerErrorException,
    );
  });

  it('maps a stats count failure to 500', async () => {
    const { service } = makeService({
      list: { data: [], error: null, count: 0 },
      statsErrorAt: 3,
    });
    await expect(service.getJobsPage(OWNER, {})).rejects.toBeInstanceOf(
      InternalServerErrorException,
    );
  });
});
