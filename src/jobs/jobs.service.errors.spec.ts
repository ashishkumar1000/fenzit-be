import {
  BadRequestException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { JobsService } from './jobs.service';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { CustomersService } from '../customers/customers.service';
import { StorageService } from '../storage/storage.service';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { membersTable } from '../../test/helpers/member-rows-stub';
import { ErrorCode } from '../common/enums/error-code.enum';

const OWNER: RequestUser = {
  userId: 'owner-uuid',
  tenantId: 'tenant-uuid',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const JOB_ID = 'job-uuid';
const DTO_CREATE = {
  customerId: 'cust-1',
  serviceLocation: 'Loc',
  skillId: 'skill-uuid-1',
  scheduledStart: '2099-06-22T09:30:00Z',
  technicianId: 'tech-1',
};

const JOB_ROW = {
  id: JOB_ID,
  job_number: 'JB-0001',
  tenant_id: 'tenant-uuid',
  customer_id: 'cust-1',
  technician_id: 'tech-1',
  service_location: 'Loc',
  scheduled_start: '2099-06-22T09:30:00Z',
  scheduled_end: null,
  status: 'scheduled',
  completed_at: null,
  current_step: null,
  priority: 'normal',
  description: null,
  notes_for_technician: null,
  created_by: 'owner-uuid',
  created_at: '2026-06-21T00:00:00Z',
  updated_at: '2026-06-21T00:00:00Z',
  skill_id: 'skill-uuid-1',
  skills: { id: 'skill-uuid-1', name: 'Plumbing' },
  workflow_templates: { version: 1, steps: [] },
};

function singleChain(result: { data: unknown; error: unknown }, eqs = 2) {
  const single = jest.fn().mockResolvedValue(result);
  let node: Record<string, unknown> = { single };
  for (let i = 0; i < eqs; i++) {
    const inner = node;
    node = { eq: jest.fn().mockReturnValue(inner) };
  }
  return { select: jest.fn().mockReturnValue(node), single };
}

function makeService(options: {
  customer?: { data: unknown; error: unknown };
  memberships?: {
    list?: { data: unknown; error: unknown };
    one?: { data: unknown; error: unknown };
  };
  before?: { data: unknown; error: unknown };
  rpc?: { data: unknown; error: unknown };
  storage?: Record<string, jest.Mock>;
}) {
  const from = jest.fn((table: string) => {
    if (table === 'customers') {
      return singleChain(
        options.customer ?? {
          data: { id: 'cust-1', tenant_id: 'tenant-uuid' },
          error: null,
        },
      );
    }
    if (table === 'memberships') {
      if (options.memberships?.list) {
        const builder: Record<string, jest.Mock> = {};
        for (const m of ['select', 'eq', 'order', 'in', 'neq']) {
          builder[m] = jest.fn(() => builder);
        }
        builder['maybeSingle'] = jest.fn(() =>
          Promise.resolve(
            options.memberships?.one ?? { data: null, error: null },
          ),
        );
        builder['then'] = jest.fn(
          (resolve: (v: unknown) => void, reject?: (e: unknown) => unknown) =>
            Promise.resolve(
              options.memberships?.list ?? { data: [], error: null },
            ).then(resolve, reject),
        );
        return builder;
      }
      return membersTable(
        options.memberships?.one
          ? {
              data: [options.memberships.one.data],
              error: options.memberships.one.error,
            }
          : { data: [], error: null },
      );
    }
    throw new Error(`unexpected table ${table}`);
  });
  const rpc = jest
    .fn()
    .mockResolvedValue(options.rpc ?? { data: [JOB_ROW], error: null });
  const storage = {
    getPresignedUploadUrl: jest.fn().mockResolvedValue('https://r2/put'),
    getPresignedReadUrl: jest.fn().mockResolvedValue('https://r2/get'),
    presignReadUrl: jest.fn().mockResolvedValue('https://r2/read'),
    ...options.storage,
  };
  const factory = {
    createAdmin: jest.fn(() => ({ from, rpc })),
  } as unknown as SupabaseClientFactory;
  const pg = { withTransaction: jest.fn() } as unknown as PgPoolFactory;
  const service = new JobsService(
    factory,
    { findOrCreateByPhone: jest.fn() } as unknown as CustomersService,
    storage as unknown as StorageService,
    pg,
  );
  return { service, from, rpc, storage };
}

describe('JobsService — createJob error mapping', () => {
  it('maps a customer validation query error to 500 (not 404)', async () => {
    const { service } = makeService({
      customer: { data: null, error: { code: '42P01', message: 'db down' } },
    });
    const error = await service
      .createJob(OWNER, DTO_CREATE as never)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as InternalServerErrorException).getResponse()).toMatchObject(
      {
        message: 'Failed to validate customer',
      },
    );
  });

  it('maps a technician lookup error to 500', async () => {
    const { service } = makeService({
      memberships: { list: { data: null, error: { message: 'db down' } } },
    });
    const error = await service
      .createJob(OWNER, DTO_CREATE as never)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as InternalServerErrorException).getResponse()).toMatchObject(
      {
        message: 'Failed to validate technician',
      },
    );
  });
});

describe('JobsService — updateJob error mapping', () => {
  const beforeRow = {
    ...JOB_ROW,
    created_by: null,
  };

  function updateService(options: {
    before?: { data: unknown; error: unknown };
    creator?: { data: unknown; error: unknown };
    membershipsList?: { data: unknown; error: unknown };
    rpc?: { data: unknown; error: unknown };
  }) {
    const from = jest.fn((table: string) => {
      if (table === 'jobs') {
        return singleChainMaybe(
          options.before ?? { data: beforeRow, error: null },
        );
      }
      if (table === 'memberships') {
        const builder: Record<string, jest.Mock> = {};
        for (const m of ['select', 'eq', 'order', 'in', 'neq']) {
          builder[m] = jest.fn(() => builder);
        }
        builder['maybeSingle'] = jest.fn(() =>
          Promise.resolve(options.creator ?? { data: null, error: null }),
        );
        builder['then'] = jest.fn(
          (resolve: (v: unknown) => void, reject?: (e: unknown) => unknown) =>
            Promise.resolve(
              options.membershipsList ?? { data: [], error: null },
            ).then(resolve, reject),
        );
        return builder;
      }
      throw new Error(`unexpected table ${table}`);
    });
    const rpc = jest
      .fn()
      .mockResolvedValue(options.rpc ?? { data: [JOB_ROW], error: null });
    const factory = {
      createAdmin: jest.fn(() => ({ from, rpc })),
    } as unknown as SupabaseClientFactory;
    const service = new JobsService(
      factory,
      {} as CustomersService,
      {} as StorageService,
      {} as PgPoolFactory,
    );
    return { service, rpc, from };
  }

  function singleChainMaybe(result: { data: unknown; error: unknown }) {
    const maybeSingle = jest.fn().mockResolvedValue(result);
    const eq2 = jest.fn().mockReturnValue({ maybeSingle });
    const eq1 = jest.fn().mockReturnValue({ eq: eq2 });
    const select = jest.fn().mockReturnValue({ eq: eq1 });
    return { select };
  }

  it('fails closed with 500 when the job creator lookup errors', async () => {
    const { service, rpc } = updateService({
      before: { data: { ...beforeRow, created_by: 'emp-1' }, error: null },
      creator: { data: null, error: { message: 'memberships down' } },
    });
    const error = await service
      .updateJob(OWNER, JOB_ID, { description: 'edited' })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as InternalServerErrorException).getResponse()).toMatchObject(
      {
        message: 'Could not check the job. Try again.',
      },
    );
    expect(rpc).not.toHaveBeenCalled();
  });

  it('maps a reassignment technician lookup error to 500', async () => {
    const { service, rpc } = updateService({
      membershipsList: { data: null, error: { message: 'db down' } },
    });
    const error = await service
      .updateJob(OWNER, JOB_ID, { technicianId: 'tech-2' })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as InternalServerErrorException).getResponse()).toMatchObject(
      {
        message: 'Failed to validate technician',
      },
    );
    expect(rpc).not.toHaveBeenCalled();
  });

  it('maps a raced technician FK violation (23503) to 404', async () => {
    const { service } = updateService({
      rpc: { data: null, error: { code: '23503', message: 'fk' } },
    });
    const error = await service
      .updateJob(OWNER, JOB_ID, { description: 'edited' })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NotFoundException);
    expect((error as NotFoundException).getResponse()).toMatchObject({
      message: 'Referenced technician not found',
    });
  });

  it('maps a moved missing customer (PT404) to 404', async () => {
    const { service } = updateService({
      rpc: { data: null, error: { code: 'PT404', message: 'missing' } },
    });
    const error = await service
      .updateJob(OWNER, JOB_ID, { customerId: 'cust-2' })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NotFoundException);
    expect((error as NotFoundException).getResponse()).toEqual({
      error_code: ErrorCode.RESOURCE_NOT_FOUND,
      message: 'Referenced customer not found',
    });
  });

  it('maps a moved inactive skill (PT400) to 400', async () => {
    const { service } = updateService({
      rpc: { data: null, error: { code: 'PT400', message: 'bad skill' } },
    });
    const error = await service
      .updateJob(OWNER, JOB_ID, { skillId: 'skill-2' })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as BadRequestException).getResponse()).toMatchObject({
      message: 'Unknown or inactive skillId',
    });
  });
});
