import { InternalServerErrorException } from '@nestjs/common';
import { JobsService } from './jobs.service';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { CustomersService } from '../customers/customers.service';
import { StorageService } from '../storage/storage.service';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { memberRow, membersTable } from '../../test/helpers/member-rows-stub';

const OWNER: RequestUser = {
  userId: 'owner-uuid',
  tenantId: 'tenant-uuid',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const JOB_ID = 'job-uuid';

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

describe('JobsService.getJobDetail — failure and signing degradation', () => {
  const customerRow = {
    id: 'cust-1',
    name: 'Priya',
    country_code: '+91',
    phone_number: '9876543210',
    address: '12 MG Road',
    city: 'Pune',
    latitude: 18.52,
    longitude: 73.86,
    address_details: null,
    formatted_address: null,
  };

  function makeDetailService(options: {
    membershipsError?: unknown;
    membershipsThrow?: boolean;
    attachments?: unknown[];
    presignReadUrl?: jest.Mock;
  }) {
    const from = jest.fn((table: string) => {
      if (table === 'jobs')
        return singleChain({ data: JOB_ROW, error: null }, 2);
      if (table === 'customers') {
        return singleChain({ data: customerRow, error: null }, 2);
      }
      if (table === 'memberships') {
        if (options.membershipsThrow) {
          const builder: Record<string, jest.Mock> & {
            then?: jest.Mock;
          } = {};
          for (const m of ['select', 'eq', 'order', 'in', 'neq']) {
            builder[m] = jest.fn(() => builder);
          }
          builder['then'] = jest.fn(
            (_resolve: unknown, reject: (e: unknown) => unknown) =>
              Promise.reject(options.membershipsError).then(undefined, reject),
          );
          return builder;
        }
        const members = membersTable(
          options.membershipsError
            ? { data: null, error: options.membershipsError }
            : { data: [memberRow('tech-1')], error: null },
        );
        return members;
      }
      if (table === 'effective_app_modules_v') {
        const builder: Record<string, jest.Mock> = {};
        for (const m of ['select', 'eq', 'in']) {
          builder[m] = jest.fn(() => builder);
        }
        builder['then'] = jest.fn((resolve: (v: unknown) => void) =>
          resolve({ data: [], error: null }),
        );
        return builder;
      }
      if (table === 'user_skills') {
        return {
          select: jest.fn().mockReturnValue({
            eq: jest.fn().mockResolvedValue({ data: [], error: null }),
          }),
        };
      }
      if (table === 'activity_logs') {
        const order = jest.fn().mockResolvedValue({ data: [], error: null });
        const eq2 = jest.fn().mockReturnValue({ order });
        const eq1 = jest.fn().mockReturnValue({ eq: eq2 });
        return { select: jest.fn().mockReturnValue({ eq: eq1 }) };
      }
      if (table === 'attachments') {
        const order = jest
          .fn()
          .mockResolvedValue({ data: options.attachments ?? [], error: null });
        const is = jest.fn().mockReturnValue({ order });
        const eq2 = jest.fn().mockReturnValue({ is });
        const eq1 = jest.fn().mockReturnValue({ eq: eq2 });
        return { select: jest.fn().mockReturnValue({ eq: eq1 }) };
      }
      throw new Error(`unexpected table ${table}`);
    });
    const storage = {
      getPresignedReadUrl:
        options.presignReadUrl ??
        jest.fn().mockResolvedValue('https://r2/read'),
      presignReadUrl: jest.fn().mockResolvedValue(null),
    };
    const factory = {
      createAdmin: jest.fn(() => ({ from })),
    } as unknown as SupabaseClientFactory;
    const service = new JobsService(
      factory,
      {} as CustomersService,
      storage as unknown as StorageService,
      {} as PgPoolFactory,
    );
    return { service, storage };
  }

  it('maps a technician member lookup rejection to 500', async () => {
    const { service } = makeDetailService({
      membershipsThrow: true,
      membershipsError: new Error('memberships down'),
    });
    await expect(service.getJobDetail(OWNER, JOB_ID)).rejects.toBeInstanceOf(
      InternalServerErrorException,
    );
  });

  it('degrades an attachment whose presigned URL fails to url null', async () => {
    const presignReadUrl = jest
      .fn()
      .mockRejectedValue(new Error('r2 signing down'));
    const { service } = makeDetailService({
      attachments: [
        {
          id: 'att-1',
          attachment_type: 'photo',
          r2_key: 'tenant/jobs/job-1/photos/a.jpg',
          created_at: '2026-06-21T00:00:00Z',
        },
      ],
      presignReadUrl,
    });

    const detail = await service.getJobDetail(OWNER, JOB_ID);

    expect(detail.attachments).toEqual([
      {
        id: 'att-1',
        type: 'photo',
        url: null,
        createdAt: '2026-06-21T00:00:00Z',
      },
    ]);
    expect(presignReadUrl).toHaveBeenCalledWith(
      'tenant/jobs/job-1/photos/a.jpg',
      3600,
    );
  });
});
