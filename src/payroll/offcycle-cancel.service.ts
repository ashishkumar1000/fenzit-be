import { assertMayEditPay } from '../members/write-guard';
import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { payrollRunAdvisoryKey } from '../common/pg/advisory-keys';
import { insertAuditRows } from '../common/members/audit-rows';
import { ErrorCode } from '../common/enums/error-code.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { PayrollMonthStatusService } from './payroll-month-status.service';
import {
  assertLineStaged,
  assertMonthUnlocked,
  assertNoRunInProgress,
  assertRecoveryFits,
} from './offcycle-validation';
import { rethrowRemovalRefusal } from './offcycle-rows';
import { internalError, requireTenant } from './payroll.helpers';

interface CancelLine {
  id: string;
  membership_id: string;
  month: string;
  label: string;
  amount: string;
  tag: string;
  status: string;
}

/**
 * Cancel a staged extra payment (28-9): the line must still be staged and its
 * month unlocked, no run may be queued or running, and cancelling an earning
 * may not strand recoveries above the month's pay. The audit row is written
 * in the same transaction, so a failed audit rolls the cancel back.
 */
@Injectable()
export class PayrollOffCycleCancelService {
  private readonly logger = new Logger(PayrollOffCycleCancelService.name);

  constructor(
    private readonly supabaseFactory: SupabaseClientFactory,
    private readonly pg: PgPoolFactory,
    private readonly monthStatus: PayrollMonthStatusService,
  ) {}

  async remove(user: RequestUser, id: string): Promise<void> {
    const tenantId = requireTenant(user);
    const admin = this.supabaseFactory.createAdmin();
    const { data: line, error } = await admin
      .from('payroll_off_cycle_lines')
      .select('id, membership_id, month, label, amount, tag, status')
      .eq('id', id)
      .eq('tenant_id', tenantId)
      .maybeSingle<CancelLine>();
    if (error) {
      this.logger.error('Failed to read the extra payment:', { error });
      throw internalError('Failed to cancel the extra payment');
    }
    if (!line) {
      throw new NotFoundException({
        error_code: ErrorCode.RESOURCE_NOT_FOUND,
        message: 'This extra payment no longer exists',
      });
    }
    const facts = await this.monthStatus.facts(tenantId);
    assertLineStaged(line.status, line.month, facts.salaryMonth);

    await this.pg.withTransaction(async (tx) => {
      await tx.query(
        `select pg_advisory_xact_lock(hashtextextended($1::text, 0))`,
        [payrollRunAdvisoryKey(tenantId, line.month)],
      );
      // Re-read under the key: a re-target or a run that flipped the line to
      // applied between the pre-read and here is refused on the truth.
      const fresh = await tx.query<
        CancelLine & { user_id: string; name: string | null }
      >(
        `select l.id, l.membership_id::text as membership_id, l.month, l.label,
                l.amount::text as amount, l.tag, l.status,
                m.user_id::text as user_id, u.name
           from public.payroll_off_cycle_lines l
           join public.memberships m on m.id = l.membership_id
           join public.users u on u.id = m.user_id
          where l.id = $1::uuid and l.tenant_id = $2::uuid
            for update of l`,
        [id, tenantId],
      );
      if (fresh.rows.length === 0) {
        throw new NotFoundException({
          error_code: ErrorCode.RESOURCE_NOT_FOUND,
          message: 'This extra payment no longer exists',
        });
      }
      const freshRow = fresh.rows[0];
      assertLineStaged(freshRow.status, freshRow.month, facts.salaryMonth);
      if (
        freshRow.month !== line.month ||
        freshRow.membership_id !== line.membership_id
      ) {
        throw new ConflictException({
          error_code: ErrorCode.OFFCYCLE_LINE_CHANGED,
          message:
            'This extra payment was changed while you were cancelling it. Reload it and try again.',
        });
      }
      await assertMayEditPay(tx, tenantId, user, freshRow.user_id);
      await assertMonthUnlocked(tx, tenantId, freshRow.month);
      await assertNoRunInProgress(tx, tenantId, freshRow.month);
      // Cancelling an earning may strand recoveries above the month's pay;
      // cancelling a recovery only lowers them.
      if (Number(freshRow.amount) > 0) {
        const name = freshRow.name ?? 'This employee';
        try {
          await assertRecoveryFits(
            tx,
            tenantId,
            freshRow.membership_id,
            freshRow.month,
            { excludeLineId: id },
          );
        } catch (e: unknown) {
          rethrowRemovalRefusal(e, name, freshRow.month);
        }
      }
      const deleted = await tx.query<CancelLine>(
        `delete from public.payroll_off_cycle_lines
          where id = $1::uuid and tenant_id = $2::uuid and status = 'staged'
          returning id, membership_id::text as membership_id, month, label,
                    amount::text as amount, tag, status`,
        [id, tenantId],
      );
      if (deleted.rows.length === 0) {
        throw new NotFoundException({
          error_code: ErrorCode.RESOURCE_NOT_FOUND,
          message: 'This extra payment no longer exists',
        });
      }
      // The audit describes the row actually deleted, not the pre-delete read.
      const removed = deleted.rows[0];
      await insertAuditRows(tx, this.logger, {
        actorUserId: user.userId,
        tenantId,
        action: 'payroll.offcycle_cancelled',
        targetUserIds: [freshRow.user_id],
        details: {
          id: removed.id,
          membershipId: removed.membership_id,
          month: removed.month,
          label: removed.label,
          amount: Number(removed.amount),
          tag: removed.tag,
        },
      });
    });
  }
}
