import { InternalServerErrorException, Logger } from '@nestjs/common';
import { ErrorCode } from '../common/enums/error-code.enum';
import { Role } from '../common/enums/role.enum';
import type { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import type { PgPoolFactory } from '../common/pg/pg-pool.factory';
import type { CustomersService } from '../customers/customers.service';
import type { JobsService } from '../jobs/jobs.service';
import type { StorageService } from '../storage/storage.service';
import { UsersService } from './users.service';

const technician: RequestUser = {
  userId: 'tech-uuid',
  tenantId: 'tenant-uuid',
  role: Role.EMPLOYEE,
  platformAdmin: false,
  rawJwt: 'jwt',
};

function thenable(result: unknown) {
  const b: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'in', 'order', 'returns']) {
    b[method] = jest.fn(() => b);
  }
  b.then = (
    resolve: (v: unknown) => unknown,
    reject?: (e: unknown) => unknown,
  ) => Promise.resolve(result).then(resolve, reject);
  return b;
}

/** Minimal admin client for the employee getMyProfile reads. */
function profileService(opts: {
  accessState?: { data?: unknown; error?: unknown };
}) {
  const row = {
    id: 'tech-uuid',
    name: 'Ravi',
    country_code: '+91',
    phone_number: '9111111111',
    email: null,
    avatar_key: null,
  };
  const employment = {
    employee_code: 'EMP-001',
    status: 'active',
    job_approval_required: false,
    join_date: null,
    exit_date: null,
    pan: null,
    date_of_birth: null,
    father_name: null,
    mother_name: null,
    spouse_name: null,
    pf_account_number: null,
    uan_number: null,
    esi_number: null,
    designation: null,
    department: null,
    bank_account_number: null,
    ifsc_code: null,
    bank_name: null,
  };
  const tenant = {
    id: 'tenant-uuid',
    company_name: 'Acme',
    gstin: null,
    address: null,
    state_code: 'MH',
    upi_vpa: null,
    logo_key: null,
    validity_until: null,
    plan_name: 'Trial',
    billing_cycle: 'Monthly',
    auto_renews: false,
    trial_ends_at: null,
    trial_welcome_seen_at: null,
  };
  const head = () => {
    const b: Record<string, unknown> = {};
    for (const method of ['eq', 'gte', 'lt', 'in']) {
      b[method] = jest.fn(() => b);
    }
    b.then = (resolve: (v: unknown) => unknown) =>
      resolve({ data: null, error: null, count: 0 });
    return b;
  };
  const list = () => {
    const b: Record<string, unknown> = {};
    for (const method of ['eq', 'not', 'or', 'gte', 'lt', 'order']) {
      b[method] = jest.fn(() => b);
    }
    b.limit = jest.fn().mockResolvedValue({ data: [], error: null });
    return b;
  };
  const from = jest.fn((table: string) => {
    if (table === 'users' || table === 'tenants') {
      const b: Record<string, unknown> = {};
      b.select = jest.fn(() => b);
      b.eq = jest.fn(() => b);
      b.single = jest.fn().mockResolvedValue({
        data: table === 'users' ? row : tenant,
        error: null,
      });
      return b;
    }
    if (table === 'memberships') {
      const b: Record<string, unknown> = {};
      b.select = jest.fn(() => b);
      b.eq = jest.fn(() => b);
      b.maybeSingle = jest
        .fn()
        .mockResolvedValue({ data: employment, error: null });
      return b;
    }
    if (table === 'effective_app_modules_v')
      return thenable({ data: [], error: null });
    if (table === 'tenant_business_types')
      return thenable({ data: [], error: null });
    if (table === 'user_skills') {
      const b: Record<string, unknown> = {};
      b.select = jest.fn(() => b);
      b.eq = jest.fn().mockResolvedValue({ data: [], error: null });
      return b;
    }
    if (table === 'jobs') {
      return {
        select: jest.fn((_cols: string, options?: { head?: boolean }) =>
          options?.head ? head() : list(),
        ),
      };
    }
    if (table === 'attendance_access_state') {
      const b: Record<string, unknown> = {};
      b.select = jest.fn(() => b);
      b.eq = jest.fn(() => b);
      b.maybeSingle = jest
        .fn()
        .mockResolvedValue(opts.accessState ?? { data: null, error: null });
      return b;
    }
    throw new Error(`unexpected table ${table}`);
  });
  const pg = {
    withTransaction: jest.fn().mockRejectedValue(new Error('tree unavailable')),
  };
  const service = new UsersService(
    { createAdmin: () => ({ from }) } as unknown as SupabaseClientFactory,
    {} as CustomersService,
    {} as JobsService,
    {} as StorageService,
    pg as unknown as PgPoolFactory,
  );
  return { service, pg };
}

describe('UsersService getMyProfile edge cases', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('pending leave count and attendance errors', () => {
    it.each<[unknown, number]>([
      [3, 3],
      ['7', 7],
      [null, 0],
      ['drifted', 0],
    ])(
      'maps pending_leave_requests %p to %i on the profile mirror',
      async (raw, expected) => {
        jest
          .spyOn(Logger.prototype, 'warn')
          .mockImplementation(() => undefined);
        const { service } = profileService({
          accessState: {
            data: {
              attendance_enabled: true,
              access_state: 'active',
              attendance_start_date: '2026-09-01',
              onboarded_at: '2026-09-01T00:00:00.000Z',
              pending_leave_requests: raw,
            },
            error: null,
          },
        });

        const result = await service.getMyProfile(technician, {});

        expect(result.attendance).toEqual({
          attendanceEnabled: true,
          attendanceAccess: 'active',
          attendanceStartDate: '2026-09-01',
          onboardedAt: '2026-09-01T00:00:00.000Z',
          pendingLeaveRequests: expected,
        });
      },
    );

    it('fails the profile with a shaped 500 when the attendance access read errors', async () => {
      const logger = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const { service } = profileService({
        accessState: { data: null, error: { code: '08006' } },
      });

      const error = await service
        .getMyProfile(technician, {})
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(InternalServerErrorException);
      expect((error as InternalServerErrorException).getResponse()).toEqual({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to fetch profile',
      });
      expect(logger).toHaveBeenCalledWith(
        'Failed to read attendance access state:',
        { error: { code: '08006' } },
      );
    });
  });
});
