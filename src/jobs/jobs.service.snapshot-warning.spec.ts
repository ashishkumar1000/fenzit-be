import { Logger } from '@nestjs/common';
import { JobsService } from './jobs.service';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { CustomersService } from '../customers/customers.service';
import { StorageService } from '../storage/storage.service';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { memberRow } from '../../test/helpers/member-rows-stub';
import type { CreateJobDto } from './dto/create-job.dto';
import * as alerts from './pending-job-notifications';

jest.mock('./pending-job-notifications', () => {
  const actual = jest.requireActual<
    typeof import('./pending-job-notifications')
  >('./pending-job-notifications');
  return { ...actual, alertApproversOfSubmission: jest.fn() };
});

const EMPLOYEE: RequestUser = {
  userId: 'tech-1',
  tenantId: 'tenant-uuid',
  role: Role.EMPLOYEE,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const JOB_ID = '11111111-1111-4111-8111-111111111111';

const DTO: CreateJobDto = {
  customerId: 'cust-1',
  serviceLocation: 'Loc',
  skillId: 'skill-uuid-1',
  scheduledStart: '2099-06-22T09:30:00Z',
  technicianId: 'tech-1',
};

const PENDING_ROW = {
  id: JOB_ID,
  job_number: 'JB-2026-0007',
  tenant_id: 'tenant-uuid',
  customer_id: 'cust-1',
  created_by: 'tech-1',
  technician_id: 'tech-1',
  service_location: 'Loc',
  scheduled_start: '2099-06-22T09:30:00Z',
  scheduled_end: null,
  status: 'pending_approval',
  completed_at: null,
  current_step: null,
  priority: 'normal',
  description: 'Fix pump',
  notes_for_technician: null,
  created_at: '2026-06-21T00:00:00Z',
  updated_at: '2026-06-21T00:00:00Z',
  skill_id: 'skill-uuid-1',
  skills: null,
  workflow_templates: null,
};

function chain(terminal: {
  single?: unknown;
  maybeSingle?: unknown;
  list?: unknown;
}) {
  const node: Record<string, unknown> = {};
  for (const method of [
    'select',
    'eq',
    'in',
    'neq',
    'not',
    'or',
    'order',
    'gte',
    'lt',
    'is',
    'gt',
  ]) {
    node[method] = jest.fn(() => node);
  }
  const none = { data: null, error: null };
  node['single'] = jest.fn().mockResolvedValue(terminal.single ?? none);
  node['maybeSingle'] = jest
    .fn()
    .mockResolvedValue(terminal.maybeSingle ?? none);
  node['then'] = (ok: (v: unknown) => unknown, fail: (e: unknown) => unknown) =>
    Promise.resolve(terminal.list ?? { data: [], error: null }).then(ok, fail);
  return node;
}

type TxResult = { rows?: unknown[]; rowCount?: number };

describe('JobsService.createJob — submission snapshot and duplicate-alert filtering', () => {
  let service: JobsService;
  let adminFrom: jest.Mock;
  let queryHandler: (sql: string, params?: unknown[]) => TxResult;
  let txCalls: Array<{ sql: string; params?: unknown[] }>;

  beforeEach(() => {
    jest.clearAllMocks();
    txCalls = [];
    queryHandler = () => ({ rows: [] });
    const tables: Record<string, unknown> = {
      memberships: chain({
        maybeSingle: {
          data: { job_approval_required: true },
          error: null,
        },
        list: { data: [memberRow('tech-1')], error: null },
      }),
      effective_app_modules_v: chain({
        maybeSingle: { data: { enabled: true }, error: null },
      }),
      customers: chain({
        single: {
          data: { id: 'cust-1', tenant_id: 'tenant-uuid' },
          error: null,
        },
      }),
      skills: chain({
        maybeSingle: { data: { id: 'skill-uuid-1' }, error: null },
      }),
      jobs: chain({
        maybeSingle: { data: PENDING_ROW, error: null },
      }),
    };
    adminFrom = jest.fn((table: string) => {
      if (!(table in tables)) throw new Error(`unexpected table ${table}`);
      return tables[table];
    });
    const admin = {
      from: adminFrom,
      rpc: jest.fn().mockResolvedValue({ data: [PENDING_ROW], error: null }),
    };
    const factory = {
      createAdmin: jest.fn(() => admin),
    } as unknown as SupabaseClientFactory;
    const pg = {
      withTransaction: (work: (tx: unknown) => unknown) =>
        work({
          query: jest.fn((sql: string, params?: unknown[]) => {
            txCalls.push({ sql, params });
            return Promise.resolve(queryHandler(sql, params));
          }),
        }),
    };
    service = new JobsService(
      factory,
      { findOrCreateByPhone: jest.fn() } as unknown as CustomersService,
      { presignReadUrl: jest.fn() } as unknown as StorageService,
      pg as unknown as PgPoolFactory,
    );
    jest
      .spyOn(service as never, 'refetchWithEmbeds' as never)
      .mockResolvedValue(PENDING_ROW as never);
    jest
      .spyOn(service as never, 'toResponse' as never)
      .mockReturnValue({ id: JOB_ID } as never);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const treeWithManager = [
    {
      user_id: 'tech-1',
      manager_id: 'mgr-1',
      role: 'employee',
      is_owner: false,
      status: 'active',
      disabled: false,
    },
    {
      user_id: 'mgr-1',
      manager_id: null,
      role: 'employee',
      is_owner: false,
      status: 'active',
      disabled: false,
    },
  ];

  it('logs a warning when the approver snapshot update matches no row but still returns the job', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    queryHandler = (sql) => {
      if (sql.includes('m.role::text')) return { rows: treeWithManager };
      if (sql.includes('update public.activity_logs')) {
        return { rowCount: 0, rows: [] };
      }
      return { rows: [] };
    };

    const result = await service.createJob(EMPLOYEE, DTO);

    expect(result).toEqual({ id: JOB_ID });
    expect(warn).toHaveBeenCalledWith(
      'Approver snapshot found no job_submitted row',
      { tenantId: 'tenant-uuid', jobId: JOB_ID },
    );
    expect(alerts.alertApproversOfSubmission).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: JOB_ID, status: 'pending_approval' }),
      ['mgr-1'],
      'tech-1',
    );
    const snapshot = txCalls.find((c) =>
      c.sql.includes('update public.activity_logs'),
    );
    expect(snapshot?.params).toEqual([JOB_ID, ['mgr-1'], 'tenant-uuid']);
  });

  it('excludes approvers already announced by a tree write from the submission alert', async () => {
    const treeWithAdmins = [
      {
        user_id: 'tech-1',
        manager_id: null,
        role: 'employee',
        is_owner: false,
        status: 'active',
        disabled: false,
      },
      {
        user_id: 'admin-a',
        manager_id: null,
        role: 'company_admin',
        is_owner: false,
        status: 'active',
        disabled: false,
      },
      {
        user_id: 'admin-b',
        manager_id: null,
        role: 'company_admin',
        is_owner: false,
        status: 'active',
        disabled: false,
      },
    ];
    queryHandler = (sql) => {
      if (sql.includes('m.role::text')) return { rows: treeWithAdmins };
      if (sql.includes('update public.activity_logs')) {
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes('select distinct user_id from public.notifications')) {
        return { rows: [{ user_id: 'admin-a' }] };
      }
      return { rows: [] };
    };

    await service.createJob(EMPLOYEE, DTO);

    const snapshot = txCalls.find((c) =>
      c.sql.includes('update public.activity_logs'),
    );
    expect(snapshot?.params).toEqual([
      JOB_ID,
      ['admin-a', 'admin-b'],
      'tenant-uuid',
    ]);
    expect(alerts.alertApproversOfSubmission).toHaveBeenCalledTimes(1);
    expect(alerts.alertApproversOfSubmission).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: JOB_ID, status: 'pending_approval' }),
      ['admin-b'],
      'tech-1',
    );
  });
});
