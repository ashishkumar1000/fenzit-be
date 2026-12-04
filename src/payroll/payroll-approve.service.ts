import {
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { payrollRunAdvisoryKey } from '../common/pg/advisory-keys';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { ErrorCode } from '../common/enums/error-code.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { monthName } from '../common/month-label';
import { internalError, requireTenant, writeAuditRow } from './payroll.helpers';
import { approveRefusal } from './lock-gate';
import { readGateFacts } from './lock-facts';
import { PayrollClock } from './payroll-clock.service';

/**
 * The owner's sign-off on a month's latest completed run (28-19). Reversible
 * by a re-run only (a new run row is unapproved); it gates the permanent lock.
 * Same rule book as the lock (`approveRefusal`), read inside one transaction
 * holding the month's advisory key, so it cannot race a run or a lock.
 * Re-approving is a no-op: same stamp, no second audit row.
 */
@Injectable()
export class PayrollApproveService {
  private readonly logger = new Logger(PayrollApproveService.name);

  constructor(
    private readonly supabaseFactory: SupabaseClientFactory,
    private readonly pg: PgPoolFactory,
    private readonly clock: PayrollClock,
  ) {}

  async approve(user: RequestUser, runId: string): Promise<void> {
    const tenantId = requireTenant(user);
    const admin = this.supabaseFactory.createAdmin();
    // Tenant-filtered: another company's run id is a 404, never a leak.
    const found = await admin
      .from('payroll_runs')
      .select('month, status')
      .eq('tenant_id', tenantId)
      .eq('id', runId)
      .maybeSingle<{ month: string; status: string }>();
    if (found.error) {
      this.logger.error('Failed to read the run:', { error: found.error });
      throw internalError('Failed to approve the payroll run');
    }
    if (!found.data) {
      throw new NotFoundException({
        error_code: ErrorCode.RESOURCE_NOT_FOUND,
        message: 'No payroll run with that id in your company',
      });
    }
    const month = found.data.month;
    if (found.data.status !== 'completed') {
      throw new ConflictException({
        error_code: ErrorCode.PAYROLL_RUN_STALE,
        message: `That ${monthName(month)} run did not finish — approve the newest completed run instead`,
      });
    }
    const today = await this.clock.today(tenantId);

    const approved = await this.pg.withTransaction(async (tx) => {
      await tx.query(
        `select pg_advisory_xact_lock(hashtextextended($1::text, 0))`,
        [payrollRunAdvisoryKey(tenantId, month)],
      );
      const { input, latestRunId } = await readGateFacts(tx, {
        tenantId,
        month,
        today,
        callerId: user.userId,
        failure: 'Failed to approve the payroll run',
      });
      const refusal = approveRefusal(input);
      if (refusal) {
        throw new HttpException(
          { error_code: refusal.code, message: refusal.message },
          refusal.httpStatus,
        );
      }
      if (latestRunId !== runId) {
        throw new ConflictException({
          error_code: ErrorCode.PAYROLL_RUN_STALE,
          message: `This is not the latest ${monthName(month)} run — approve the newest run instead`,
        });
      }
      const res = await tx.query(
        `update public.payroll_runs
            set approved_by = $3::uuid, approved_at = now(), updated_at = now()
          where id = $1::uuid and tenant_id = $2::uuid and approved_at is null`,
        [runId, tenantId, user.userId],
      );
      return (res.rowCount ?? 0) > 0;
    });

    if (!approved) return; // already approved: idempotent, no second audit row
    await writeAuditRow(admin, this.logger, 'run approval', {
      actorId: user.userId,
      tenantId,
      action: 'payroll.month_approved',
      targetUser: null,
      details: { month, runId },
    });
  }
}
