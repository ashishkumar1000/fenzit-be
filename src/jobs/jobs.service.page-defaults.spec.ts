import { BadRequestException } from '@nestjs/common';
import { JobsService } from './jobs.service';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { CustomersService } from '../customers/customers.service';
import { StorageService } from '../storage/storage.service';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';

const OWNER: RequestUser = {
  userId: 'owner-uuid',
  tenantId: 'tenant-uuid',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

function makeService() {
  const from = jest.fn((table: string) => {
    if (table !== 'jobs_overview') throw new Error(`unexpected table ${table}`);
    return {
      select: jest.fn((columns: string) => {
        const result =
          columns === '*'
            ? { data: null, error: null, count: null }
            : { data: null, error: null, count: 0 };
        const node: Record<string, unknown> = {};
        for (const method of ['eq', 'or', 'gte', 'order']) {
          node[method] = jest.fn(() => node);
        }
        node['range'] = jest.fn(() => Promise.resolve(result));
        node['then'] = (resolve: (v: unknown) => void) => resolve(result);
        return node;
      }),
    };
  });
  const factory = {
    createAdmin: jest.fn(() => ({ from })),
  } as unknown as SupabaseClientFactory;
  return new JobsService(
    factory,
    {} as CustomersService,
    {} as StorageService,
    {} as PgPoolFactory,
  );
}

describe('JobsService.getJobsPage — default page bounds', () => {
  it('defaults a null count to an empty page with one page minimum', async () => {
    const page = await makeService().getJobsPage(OWNER, {});
    expect(page).toMatchObject({ data: [], total: 0, pages: 1 });
  });

  it('refuses a caller with no company before any query', async () => {
    await expect(
      makeService().getJobsPage({ ...OWNER, tenantId: null }, {}),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
