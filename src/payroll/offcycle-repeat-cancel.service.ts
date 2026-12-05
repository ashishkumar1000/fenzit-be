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
import { monthLabel } from '../common/month-label';
import { assertRecoveryFits } from './offcycle-validation';
import { rethrowRemovalRefusal } from './offcycle-rows';
import { assertNoRunInProgressIn } from './offcycle-repeat';
import {
  internalError,
  requireTenant,
  validationError,
} from './payroll.helpers';

interface RepeatLine {
  id: string;
  membership_id: string;
  month: string;
  label: string;
  amount: string;
  tag: string;
  status: string;
  user_id: string;
  name: string | null;
}

/**
 * Cancel the remaining months of a repeating extra payment (28-10): every
 * staged line goes in one transaction; months already paid stay. The audit
 * row is written in the same transaction, so a failure rolls it all back.
 */
@Injectable()
export class PayrollOffCycleRepeatCancelService {
  private readonly logger = new Logger(PayrollOffCycleRepeatCancelService.name);

  constructor(
    private readonly supabaseFactory: SupabaseClientFactory,
    private readonly pg: PgPoolFactory,
  ) {}

  async cancelGroup(user: RequestUser, groupId: string): Promise<void> {
    const tenantId = requireTenant(user);
    const admin = this.supabaseFactory.createAdmin();
    const { data, error } = await admin
      .from('payroll_off_cycle_lines')
      .select('month, status')
      .eq('tenant_id', tenantId)
      .eq('repeat_group_id', groupId);
    if (error) {
      this.logger.error('Failed to read the repeated extra payments:', {
        error,
      });
      throw internalError('Failed to cancel the repeating extra payment');
    }
    const lines = (data ?? []) as Array<{ month: string; status: string }>;
    if (lines.length === 0) {
      throw new NotFoundException({
        error_code: ErrorCode.RESOURCE_NOT_FOUND,
        message: 'This repeating extra payment no longer exists',
      });
    }
    if (!lines.some((l) => l.status === 'staged')) {
      throw validationError(
        'Nothing is left to cancel: every month of this repeat is already on a payslip.',
      );
    }
    const months = [
      ...new Set(
        lines.filter((l) => l.status === 'staged').map((l) => l.month),
      ),
    ].sort();

    await this.pg.withTransaction(async (tx) => {
      for (const m of months) {
        await tx.query(
          `select pg_advisory_xact_lock(hashtextextended($1::text, 0))`,
          [payrollRunAdvisoryKey(tenantId, m)],
        );
      }
      const fresh = await tx.query<RepeatLine>(
        `select l.id, l.membership_id::text as membership_id, l.month, l.label,
                l.amount::text as amount, l.tag, l.status,
                m.user_id::text as user_id, u.name
           from public.payroll_off_cycle_lines l
           join public.memberships m on m.id = l.membership_id
           join public.users u on u.id = m.user_id
          where l.tenant_id = $1::uuid and l.repeat_group_id = $2::uuid
            and l.status = 'staged'
            for update of l`,
        [tenantId, groupId],
      );
      if (fresh.rows.length === 0) {
        const stillThere = await tx.query<{ ok: number }>(
          `select 1 as ok from public.payroll_off_cycle_lines
            where tenant_id = $1::uuid and repeat_group_id = $2::uuid limit 1`,
          [tenantId, groupId],
        );
        if (stillThere.rows.length > 0) {
          throw validationError(
            'Nothing is left to cancel: every month of this repeat is already on a payslip.',
          );
        }
        throw new NotFoundException({
          error_code: ErrorCode.RESOURCE_NOT_FOUND,
          message: 'This repeating extra payment no longer exists',
        });
      }
      const keyed = new Set(months);
      if (fresh.rows.some((row) => !keyed.has(row.month))) {
        throw new ConflictException({
          error_code: ErrorCode.OFFCYCLE_LINE_CHANGED,
          message:
            'This repeat was changed while you were cancelling it. Reload and try again.',
        });
      }
      for (const subject of new Set(fresh.rows.map((r) => r.user_id))) {
        await assertMayEditPay(tx, tenantId, user, subject);
      }
      const locked = await tx.query<{ month: string }>(
        `select month from public.payroll_month_locks
          where tenant_id = $1::uuid and month = any($2::text[])
          order by month limit 1`,
        [tenantId, months],
      );
      if (locked.rows.length > 0) {
        throw new ConflictException({
          error_code: ErrorCode.PAYROLL_MONTH_LOCKED,
          message: `${monthLabel(locked.rows[0].month)} is locked.`,
        });
      }
      await assertNoRunInProgressIn(tx, tenantId, months);
      for (const row of fresh.rows) {
        if (Number(row.amount) > 0) {
          try {
            await assertRecoveryFits(
              tx,
              tenantId,
              row.membership_id,
              row.month,
              { excludeLineId: row.id },
            );
          } catch (e: unknown) {
            rethrowRemovalRefusal(e, row.name ?? 'This employee', row.month);
          }
        }
      }
      const ids = fresh.rows.map((row) => row.id);
      const deleted = await tx.query<{ id: string }>(
        `delete from public.payroll_off_cycle_lines
          where tenant_id = $1::uuid and id = any($2::uuid[])
            and status = 'staged'
          returning id`,
        [tenantId, ids],
      );
      if (deleted.rows.length !== ids.length) {
        throw new NotFoundException({
          error_code: ErrorCode.RESOURCE_NOT_FOUND,
          message: 'This repeating extra payment no longer exists',
        });
      }
      await insertAuditRows(tx, this.logger, {
        actorUserId: user.userId,
        tenantId,
        action: 'payroll.offcycle_repeat_cancelled',
        targetUserIds: [...new Set(fresh.rows.map((row) => row.user_id))],
        details: {
          groupId,
          label: fresh.rows[0].label,
          cancelledIds: ids,
          months: fresh.rows.map((row) => row.month).sort(),
          total: Number(
            fresh.rows
              .reduce((sum, row) => sum + Number(row.amount), 0)
              .toFixed(2),
          ),
          employeeIds: [...new Set(fresh.rows.map((r) => r.membership_id))],
        },
      });
    });
  }
}
