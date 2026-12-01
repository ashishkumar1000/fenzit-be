import {
  BadRequestException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { StorageService } from '../storage/storage.service';
import { MembersService } from './members.service';
import { MembersController } from './members.controller';
import { JobSettingsDto } from './dto/job-settings.dto';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';
import { ErrorCode } from '../common/enums/error-code.enum';
import { permissionsFor } from '../common/permissions/permissions';
import { CAN_KEY } from '../common/decorators/can.decorator';
import { listCompanyMembers } from '../common/members/company-members';

const owner: RequestUser = {
  userId: 'owner-1',
  tenantId: 'tenant-A',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

interface Tracked {
  text: string;
  params: unknown[];
}

/**
 * The write is a plain transaction since SPEC-employee-app-visibility (no
 * stored procedure). This fake pool answers by statement shape and records
 * every statement, so a test can prove what was and was not written.
 */
function serviceWithDb(opts: {
  membership?: {
    id: string;
    role: string;
    status: string;
    job_approval_required: boolean;
  } | null;
  moduleEnabled?: boolean | null;
}) {
  const queries: Tracked[] = [];
  const tx = {
    query: (text: string, params: unknown[] = []) => {
      queries.push({ text, params });
      if (text.includes('from public.memberships')) {
        return Promise.resolve(
          opts.membership
            ? { rows: [opts.membership], rowCount: 1 }
            : { rows: [], rowCount: 0 },
        );
      }
      if (text.includes('from public.effective_app_modules_v')) {
        return Promise.resolve(
          opts.moduleEnabled == null
            ? { rows: [], rowCount: 0 }
            : { rows: [{ enabled: opts.moduleEnabled }], rowCount: 1 },
        );
      }
      if (text.includes('insert into public.audit_log')) {
        return Promise.resolve({ rows: [], rowCount: 1 });
      }
      return Promise.resolve({ rows: [], rowCount: 1 });
    },
  };
  const pgPool = {
    withTransaction: <T>(work: (client: typeof tx) => Promise<T>) => work(tx),
  } as unknown as PgPoolFactory;
  const service = new MembersService(
    {} as unknown as SupabaseClientFactory,
    {} as unknown as StorageService,
    pgPool,
  );
  return { service, queries };
}

const employee = {
  id: 'm-1',
  role: Role.EMPLOYEE,
  status: 'active',
  job_approval_required: true,
};

const writes = (queries: Tracked[]) =>
  queries.filter(
    (q) =>
      q.text.includes('insert into public.membership_app_modules') ||
      q.text.includes('update public.memberships'),
  );
const audits = (queries: Tracked[]) =>
  queries.filter((q) => q.text.includes('insert into public.audit_log'));

describe('MembersService.setJobSettings', () => {
  it('refuses without a company before touching the database', async () => {
    const { service, queries } = serviceWithDb({ membership: employee });
    await expect(
      service.setJobSettings({ ...owner, tenantId: null }, 'emp-1', {
        canCreateJobs: true,
        jobApprovalRequired: true,
      }),
    ).rejects.toThrow(BadRequestException);
    expect(queries).toHaveLength(0);
  });

  it('a missing or removed member is a 404', async () => {
    const { service } = serviceWithDb({ membership: null });
    await expect(
      service.setJobSettings(owner, 'emp-1', {
        canCreateJobs: true,
        jobApprovalRequired: true,
      }),
    ).rejects.toThrow(NotFoundException);
  });

  it('the company owner is not configurable, with NOT_AN_EMPLOYEE', async () => {
    const { service } = serviceWithDb({
      membership: { ...employee, role: Role.COMPANY_ADMIN },
    });
    const error = await service
      .setJobSettings(owner, 'owner-2', {
        canCreateJobs: true,
        jobApprovalRequired: true,
      })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as BadRequestException).getResponse()).toMatchObject({
      error_code: ErrorCode.NOT_AN_EMPLOYEE,
    });
  });

  it('saving off against a company-wide on writes the person off (resolved, not raw)', async () => {
    // The company value is on, the person has no override: the RESOLVED value
    // is true, so "off" is a real change and must be written.
    const { service, queries } = serviceWithDb({
      membership: employee,
      moduleEnabled: true,
    });
    await service.setJobSettings(owner, 'emp-1', {
      canCreateJobs: false,
      jobApprovalRequired: true,
    });

    const written = writes(queries);
    expect(written).toHaveLength(1);
    expect(written[0].text).toContain('membership_app_modules');
    expect(written[0].params).toContain(false);
    expect(audits(queries)).toHaveLength(1);
  });

  it('writes the create-jobs module and the approval switch, and one audit row', async () => {
    const { service, queries } = serviceWithDb({
      membership: employee,
      moduleEnabled: false,
    });
    const result = await service.setJobSettings(owner, 'emp-1', {
      canCreateJobs: true,
      jobApprovalRequired: false,
    });

    expect(result).toEqual({
      userId: 'emp-1',
      canCreateJobs: true,
      jobApprovalRequired: false,
    });
    const written = writes(queries);
    expect(written).toHaveLength(2);
    expect(written[0].text).toContain('membership_app_modules');
    expect(written[0].text).toContain("'create_jobs'");
    expect(written[1].text).toContain('job_approval_required');
    expect(audits(queries)).toHaveLength(1);
  });

  it('writes only the part that changed', async () => {
    const { service, queries } = serviceWithDb({
      membership: employee,
      moduleEnabled: true,
    });
    await service.setJobSettings(owner, 'emp-1', {
      canCreateJobs: true,
      jobApprovalRequired: false,
    });
    expect(writes(queries)).toHaveLength(1);
    expect(writes(queries)[0].text).toContain('job_approval_required');
  });

  it('a no-op save writes nothing and writes no audit row', async () => {
    const { service, queries } = serviceWithDb({
      membership: employee,
      moduleEnabled: true,
    });
    await service.setJobSettings(owner, 'emp-1', {
      canCreateJobs: true,
      jobApprovalRequired: true,
    });
    expect(writes(queries)).toHaveLength(0);
    expect(audits(queries)).toHaveLength(0);
  });

  it('a failed transaction surfaces as an error, never a made-up success', async () => {
    const tx = {
      query: () => Promise.reject(new Error('connection lost')),
    };
    const pgPool = {
      withTransaction: <T>(work: (client: typeof tx) => Promise<T>) => work(tx),
    } as unknown as PgPoolFactory;
    const service = new MembersService(
      {} as unknown as SupabaseClientFactory,
      {} as unknown as StorageService,
      pgPool,
    );
    const err = await service
      .setJobSettings(owner, 'emp-1', {
        canCreateJobs: true,
        jobApprovalRequired: true,
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(InternalServerErrorException);
  });
});

describe('JobSettingsDto validation', () => {
  const check = async (body: Record<string, unknown>) =>
    validate(plainToInstance(JobSettingsDto, body));

  it('accepts two real booleans', async () => {
    expect(
      await check({ canCreateJobs: true, jobApprovalRequired: false }),
    ).toHaveLength(0);
  });

  it.each([
    ['a string "true"', { canCreateJobs: 'true', jobApprovalRequired: true }],
    ['the number 1', { canCreateJobs: 1, jobApprovalRequired: true }],
    ['null', { canCreateJobs: null, jobApprovalRequired: true }],
    ['a missing field', { canCreateJobs: true }],
    ['an empty body', {}],
  ])('rejects %s', async (_label, body) => {
    expect((await check(body)).length).toBeGreaterThan(0);
  });
});

describe('job-settings permission', () => {
  it('the company admin of a company holds it', () => {
    expect(permissionsFor(Role.COMPANY_ADMIN).has('member.job_settings')).toBe(
      true,
    );
  });

  it('a platform admin does not hold it, even though they hold the other admin permissions', () => {
    expect(permissionsFor(Role.PLATFORM_ADMIN).has('member.job_settings')).toBe(
      false,
    );
  });

  it('employees and viewers do not hold it', () => {
    expect(permissionsFor(Role.EMPLOYEE).has('member.job_settings')).toBe(
      false,
    );
    expect(permissionsFor(Role.VIEWER).has('member.job_settings')).toBe(false);
  });

  it('the route requires exactly that permission', () => {
    const handler = MembersController.prototype.setJobSettings;
    expect(Reflect.getMetadata(CAN_KEY, handler)).toEqual([
      'member.job_settings',
    ]);
  });
});

describe('company member list carries the job switches', () => {
  function admin(rows: unknown[], modules: unknown[] = []) {
    const table = (name: string, data: unknown[]) => {
      const builder: Record<string, unknown> = {};
      for (const method of ['select', 'eq', 'neq', 'order', 'in']) {
        builder[method] = jest.fn(() => builder);
      }
      builder['then'] = (resolve: (v: unknown) => void) =>
        resolve({ data, error: null });
      builder['table'] = name;
      return builder;
    };
    return {
      from: jest.fn((name: string) =>
        table(name, name === 'memberships' ? rows : modules),
      ),
    } as never;
  }

  const row = (overrides: Record<string, unknown>) => ({
    id: 'm-1',
    user_id: 'u-1',
    role: 'employee',
    status: 'active',
    employee_code: 'EMP-001',
    created_at: '2026-11-01T00:00:00Z',
    job_approval_required: true,
    users: {
      name: 'Ravi',
      country_code: '+91',
      phone_number: '9876543210',
      disabled: false,
      avatar_key: null,
    },
    ...overrides,
  });

  it('reads canCreateJobs from the resolved module map, not a column', async () => {
    const [m] = await listCompanyMembers(
      admin([row({})], [{ membership_id: 'm-1', enabled: true }]),
      'tenant-A',
    );
    expect(m).toMatchObject({
      membershipId: 'm-1',
      canCreateJobs: true,
      jobApprovalRequired: true,
    });
  });

  it('a person with no resolved row cannot create jobs', async () => {
    const [m] = await listCompanyMembers(admin([row({})], []), 'tenant-A');
    expect(m).toMatchObject({
      membershipId: 'm-1',
      canCreateJobs: false,
      jobApprovalRequired: true,
    });
  });
});
