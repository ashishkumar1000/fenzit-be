import {
  ForbiddenException,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';
import { ErrorCode } from '../common/enums/error-code.enum';
import { Role } from '../common/enums/role.enum';
import { RequestUser } from '../common/interfaces/request-user.interface';

const logger = new Logger('EmployeeSubmission');

/** Result for an employee's new job: does the owner need to approve it first? */
export interface EmployeeSubmission {
  pendingApproval: boolean;
}

/**
 * CAP-2 / CAP-3 / CAP-4. For an employee creating a job, reads the caller's own
 * membership switches (set by the owner, story 1) and refuses when they may not
 * create jobs, or when they try to give the job to someone else (non-goal).
 *
 * Returns null for owners: no switch applies to them and their jobs are not
 * pending. Runs before any customer is created, so a refused request leaves no trace.
 */
export async function resolveEmployeeSubmission(
  admin: SupabaseClient,
  caller: RequestUser,
  technicianId: string,
): Promise<EmployeeSubmission | null> {
  if (caller.role !== Role.EMPLOYEE) return null;

  if (technicianId !== caller.userId) {
    throw new ForbiddenException({
      error_code: ErrorCode.FORBIDDEN,
      message: 'Employees can only create jobs for themselves',
    });
  }

  const [member, module] = await Promise.all([
    admin
      .from('memberships')
      .select('job_approval_required')
      .eq('user_id', caller.userId)
      .eq('tenant_id', caller.tenantId as string)
      .eq('status', 'active')
      .maybeSingle<{ job_approval_required: boolean }>(),
    // SPEC-employee-app-visibility: `can_create_jobs` moved to the resolved
    // employee-app map, so one resolver answers for the console, the app and
    // this refusal.
    admin
      .from('effective_app_modules_v')
      .select('enabled')
      .eq('tenant_id', caller.tenantId as string)
      .eq('user_id', caller.userId)
      .eq('module_key', 'create_jobs')
      .maybeSingle<{ enabled: boolean }>(),
  ]);

  if (member.error) {
    logger.error('Failed to read job switches:', { error: member.error });
    throw new InternalServerErrorException({
      error_code: ErrorCode.INTERNAL_SERVER_ERROR,
      message: 'Failed to create job',
    });
  }
  if (module.error) {
    logger.error('Failed to read the create-jobs module:', {
      error: module.error,
    });
    throw new InternalServerErrorException({
      error_code: ErrorCode.INTERNAL_SERVER_ERROR,
      message: 'Failed to create job',
    });
  }
  if (!member.data || module.data?.enabled !== true) {
    throw new ForbiddenException({
      error_code: ErrorCode.APP_MODULE_DISABLED,
      message:
        'Your company owner has turned off job creation. Please ask them to turn it on.',
    });
  }
  return { pendingApproval: member.data.job_approval_required };
}
