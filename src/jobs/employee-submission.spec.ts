import {
  ForbiddenException,
  InternalServerErrorException,
} from '@nestjs/common';
import { SupabaseClient } from '@supabase/supabase-js';
import { ErrorCode } from '../common/enums/error-code.enum';
import { Role } from '../common/enums/role.enum';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { CAN_KEY } from '../common/decorators/can.decorator';
import { JobsController } from './jobs.controller';
import { resolveEmployeeSubmission } from './employee-submission';

interface ReadOptions {
  member: { job_approval_required: boolean } | null;
  module: { enabled: boolean } | null;
  memberError?: unknown;
  moduleError?: unknown;
}

/**
 * The submission gate now reads two things: the membership's approval switch
 * and the resolved `create_jobs` employee-app module
 * (SPEC-employee-app-visibility — `can_create_jobs` is gone).
 */
function reads(options: ReadOptions) {
  const calls: string[] = [];
  const node = (result: unknown) => {
    const builder: Record<string, unknown> = {
      maybeSingle: jest.fn().mockResolvedValue(result),
    };
    builder['select'] = jest.fn(() => builder);
    builder['eq'] = jest.fn(() => builder);
    return builder;
  };
  const from = jest.fn((table: string) => {
    calls.push(table);
    return table === 'memberships'
      ? node({ data: options.member, error: options.memberError ?? null })
      : node({ data: options.module, error: options.moduleError ?? null });
  });
  return { admin: { from } as unknown as SupabaseClient, from, calls };
}

const employee: RequestUser = {
  userId: 'emp-1',
  tenantId: 'tenant-A',
  role: Role.EMPLOYEE,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const owner: RequestUser = {
  userId: 'owner-1',
  tenantId: 'tenant-A',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const bodyOf = (e: unknown) => (e as { getResponse(): unknown }).getResponse();

describe('resolveEmployeeSubmission (CAP-2, CAP-3, CAP-4)', () => {
  it('owners get null and no read: their jobs are never pending', async () => {
    const read = reads({ member: null, module: null });
    const r = await resolveEmployeeSubmission(read.admin, owner, 'owner-1');
    expect(r).toBeNull();
    expect(read.from).not.toHaveBeenCalled();
  });

  it('reads the membership and the resolved create-jobs module for the caller only', async () => {
    const read = reads({
      member: { job_approval_required: true },
      module: { enabled: true },
    });
    await resolveEmployeeSubmission(read.admin, employee, 'emp-1');
    expect(read.calls).toEqual(['memberships', 'effective_app_modules_v']);
  });

  it('approval on: the job is pending (CAP-4)', async () => {
    const read = reads({
      member: { job_approval_required: true },
      module: { enabled: true },
    });
    expect(
      await resolveEmployeeSubmission(read.admin, employee, 'emp-1'),
    ).toEqual({ pendingApproval: true });
  });

  it('approval off: the job goes straight to assigned (CAP-3)', async () => {
    const read = reads({
      member: { job_approval_required: false },
      module: { enabled: true },
    });
    expect(
      await resolveEmployeeSubmission(read.admin, employee, 'emp-1'),
    ).toEqual({ pendingApproval: false });
  });

  it('creation switched off: refused with the module code and a plain reason (CAP-2)', async () => {
    const read = reads({
      member: { job_approval_required: true },
      module: { enabled: false },
    });
    const err = await resolveEmployeeSubmission(
      read.admin,
      employee,
      'emp-1',
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(bodyOf(err)).toEqual({
      error_code: ErrorCode.APP_MODULE_DISABLED,
      message:
        'Your company owner has turned off job creation. Please ask them to turn it on.',
    });
  });

  it('no active membership is refused the same way', async () => {
    const read = reads({ member: null, module: { enabled: true } });
    await expect(
      resolveEmployeeSubmission(read.admin, employee, 'emp-1'),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('an employee cannot give the job to someone else, and nothing is read', async () => {
    const read = reads({
      member: { job_approval_required: false },
      module: { enabled: true },
    });
    const err = await resolveEmployeeSubmission(
      read.admin,
      employee,
      'emp-2',
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(bodyOf(err)).toEqual({
      error_code: ErrorCode.FORBIDDEN,
      message: 'Employees can only create jobs for themselves',
    });
    expect(read.from).not.toHaveBeenCalled();
  });

  it('a failed membership read is a 500, never a silent default', async () => {
    const read = reads({
      member: null,
      module: { enabled: true },
      memberError: { code: '08006' },
    });
    await expect(
      resolveEmployeeSubmission(read.admin, employee, 'emp-1'),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('a failed module read is a 500, never a silent default', async () => {
    const read = reads({
      member: { job_approval_required: true },
      module: null,
      moduleError: { code: '08006' },
    });
    await expect(
      resolveEmployeeSubmission(read.admin, employee, 'emp-1'),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
  });
});

describe('POST /jobs permission (CAP-2)', () => {
  it('both owners (job.write) and employees (job.create_own) may reach it, nobody else by default', () => {
    const handler = JobsController.prototype.createJob;
    expect(Reflect.getMetadata(CAN_KEY, handler)).toEqual([
      'job.write',
      'job.create_own',
    ]);
  });
});
