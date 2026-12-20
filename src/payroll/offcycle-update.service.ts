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
import { ErrorCode } from '../common/enums/error-code.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { monthLabel } from '../common/month-label';
import {
  OffCycleLineView,
  UpdateOffCycleLineDto,
} from './dto/payroll-offcycle.dto';
import { PayrollMonthStatusService } from './payroll-month-status.service';
import {
  assertAddableMonth,
  assertAmount,
  assertLabel,
  assertLineStaged,
  assertMonthUnlocked,
  assertNoRunInProgress,
  assertRecoveryFits,
  loadActiveEmployee,
  storedTag,
} from './offcycle-validation';
import {
  isUniqueViolation,
  LINE_COLUMNS,
  LineRow,
  toView,
} from './offcycle-rows';
import { repeatSummaries } from './offcycle-repeat';
import { internalError, requireTenant, writeAuditRow } from './payroll.helpers';

/**
 * Staged-only edits of an extra payment (28-9): re-target the month (the
 * orphan remedy — only the current salary month), fix the amount/label/tag,
 * or move the line to the right employee. Applied lines are immutable.
 * Re-runs every add rule; refuses while a run is queued or running for any
 * month the edit touches.
 */
@Injectable()
export class PayrollOffCycleUpdateService {
  private readonly logger = new Logger(PayrollOffCycleUpdateService.name);

  constructor(
    private readonly supabaseFactory: SupabaseClientFactory,
    private readonly pg: PgPoolFactory,
    private readonly monthStatus: PayrollMonthStatusService,
  ) {}

  async update(
    user: RequestUser,
    id: string,
    dto: UpdateOffCycleLineDto,
  ): Promise<OffCycleLineView> {
    const tenantId = requireTenant(user);
    const admin = this.supabaseFactory.createAdmin();
    const { data: line, error } = await admin
      .from('payroll_off_cycle_lines')
      .select(LINE_COLUMNS)
      .eq('id', id)
      .eq('tenant_id', tenantId)
      .maybeSingle<LineRow>();
    if (error) {
      this.logger.error('Failed to read the extra payment:', { error });
      throw internalError('Failed to update the extra payment');
    }
    if (!line) {
      throw new NotFoundException({
        error_code: ErrorCode.RESOURCE_NOT_FOUND,
        message: 'This extra payment no longer exists',
      });
    }
    // Read once, pre-tx: the salary month and the locked set never change
    // inside one edit, and the pool is small.
    const facts = await this.monthStatus.facts(tenantId);
    assertLineStaged(line.status, line.month, facts.salaryMonth);

    const month = dto.month ?? line.month;
    const membershipId = dto.membershipId ?? line.membership_id;
    // Only a NEW negative amount re-asks for the acknowledgment; re-sending
    // an unchanged recovery (or any edit that keeps it negative) keeps the
    // stored consent. A full-row resend with the same amount is not "new".
    const amount = dto.amount ?? Number(line.amount);
    const amountChanged =
      dto.amount !== undefined && dto.amount !== Number(line.amount);
    // Early feedback only: the locked fresh row is the authority for the
    // acknowledgment below, so a concurrent flip to negative cannot borrow
    // the pre-read line's state.
    const acknowledgedSeen = dto.acknowledged === true || !amountChanged;
    assertAmount(amount, acknowledgedSeen);
    assertLabel(dto.label);
    const monthChanged = dto.month !== undefined && dto.month !== line.month;
    if (monthChanged) {
      // A re-target may only go to the current salary month; a locked month
      // answers "locked" first. A month-only edit is verified in the tx.
      assertAddableMonth(facts, month);
    }
    const employee = await loadActiveEmployee(
      admin,
      this.logger,
      tenantId,
      membershipId,
      month,
    );

    let writtenLabel = dto.label?.trim() ?? line.label;
    let oldState = {
      membershipId: line.membership_id,
      month: line.month,
      label: line.label,
      amount: Number(line.amount),
      tag: line.tag,
    };
    const months = [...new Set([line.month, month])].sort();
    const updated = await this.pg
      .withTransaction(async (tx) => {
        for (const m of months) {
          await tx.query(
            `select pg_advisory_xact_lock(hashtextextended($1::text, 0))`,
            [payrollRunAdvisoryKey(tenantId, m)],
          );
        }
        const fresh = await tx.query<{
          status: string;
          month: string;
          membership_id: string;
          amount: string;
          acknowledged: boolean;
          tag: string;
          label: string;
          user_id: string;
        }>(
          `select l.status, l.month, l.membership_id::text as membership_id,
                  l.amount::text as amount, l.acknowledged, l.tag, l.label,
                  m.user_id::text as user_id
             from public.payroll_off_cycle_lines l
             join public.memberships m on m.id = l.membership_id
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
        const freshAmount = Number(freshRow.amount);
        const freshTag = freshRow.tag as 'wage' | 'bonus';
        assertLineStaged(freshRow.status, freshRow.month, facts.salaryMonth);
        if (
          freshRow.month !== line.month ||
          freshRow.membership_id !== line.membership_id
        ) {
          throw new ConflictException({
            error_code: ErrorCode.OFFCYCLE_LINE_CHANGED,
            message:
              'This extra payment was changed while you were editing it. Reload it and try again.',
          });
        }
        // Both the line's current owner and its new one (a re-target).
        for (const subject of new Set([employee.userId, freshRow.user_id])) {
          await assertMayEditPay(tx, tenantId, user, subject);
        }
        await assertMonthUnlocked(tx, tenantId, month);
        for (const m of months) {
          await assertNoRunInProgress(tx, tenantId, m);
        }
        // Validate the RESULT from the fresh, locked row, including the
        // request's acknowledgment — a concurrent flip to negative must not
        // manufacture consent. A label-only edit of a recovery keeps the
        // stored acknowledgment only; a new/changed negative needs this
        // request's explicit acknowledgment.
        const resultAmount = dto.amount ?? freshAmount;
        const resultChanged = resultAmount !== freshAmount;
        const acknowledged =
          dto.acknowledged === true ||
          (!resultChanged && freshRow.acknowledged === true);
        assertAmount(resultAmount, acknowledged);
        const sameSlot =
          membershipId === freshRow.membership_id && month === freshRow.month;
        if (!(sameSlot && resultAmount === freshAmount)) {
          if (
            resultAmount < 0 ||
            (sameSlot && freshAmount > 0 && resultAmount < freshAmount)
          ) {
            await assertRecoveryFits(tx, tenantId, membershipId, month, {
              excludeLineId: id,
              add: [{ amount: resultAmount }],
            });
          }
          if (!sameSlot && freshAmount > 0) {
            // A positive line leaves its source: the source's recoveries may
            // no longer fit its lower gross. A locked or now-inactive source
            // is never blocked (the orphan and wrong-employee remedies).
            const sourceLock = await tx.query<{ month: string }>(
              `select month from public.payroll_month_locks
                where tenant_id = $1::uuid and month = $2`,
              [tenantId, freshRow.month],
            );
            const sourceEmployee = await tx.query<{ id: string }>(
              `select id from public.memberships
                where id = $1::uuid and tenant_id = $2::uuid
                  and not is_owner and status = 'active'`,
              [freshRow.membership_id, tenantId],
            );
            if (
              sourceLock.rows.length === 0 &&
              sourceEmployee.rows.length > 0
            ) {
              await assertRecoveryFits(
                tx,
                tenantId,
                freshRow.membership_id,
                freshRow.month,
                { excludeLineId: id },
              );
            }
          }
        }
        writtenLabel = dto.label?.trim() ?? freshRow.label;
        oldState = {
          membershipId: freshRow.membership_id,
          month: freshRow.month,
          label: freshRow.label,
          amount: freshAmount,
          tag: freshTag,
        };
        const res = await tx.query<LineRow>(
          `update public.payroll_off_cycle_lines
            set membership_id = $2::uuid, month = $3, label = btrim($4),
                amount = $5, tag = $6, acknowledged = $7, updated_at = now()
          where id = $1::uuid and tenant_id = $8::uuid
          returning ${LINE_COLUMNS}`,
          [
            id,
            membershipId,
            month,
            writtenLabel,
            resultAmount.toFixed(2),
            storedTag(resultAmount, dto.tag ?? freshTag),
            resultAmount < 0,
            tenantId,
          ],
        );
        if (res.rows.length === 0) {
          throw new NotFoundException({
            error_code: ErrorCode.RESOURCE_NOT_FOUND,
            message: 'This extra payment no longer exists',
          });
        }
        return res.rows[0];
      })
      .catch((e: unknown) => {
        if (isUniqueViolation(e)) {
          throw new ConflictException({
            error_code: ErrorCode.DUPLICATE_RESOURCE,
            message: `${employee.name ?? 'This employee'} already has an extra payment called "${writtenLabel}" for ${monthLabel(month)}`,
          });
        }
        throw e;
      });

    // Best-effort, post-commit: an audit failure never undoes the edit.
    await writeAuditRow(
      this.supabaseFactory.createAdmin(),
      this.logger,
      'extra payment edit',
      {
        actorId: user.userId,
        tenantId,
        action: 'payroll.offcycle_updated',
        targetUser: employee.userId,
        details: {
          id,
          old: oldState,
          new: {
            membershipId: updated.membership_id,
            month: updated.month,
            label: updated.label,
            amount: Number(updated.amount),
            tag: updated.tag,
          },
        },
      },
    );
    const summaries = await repeatSummaries(
      this.pg,
      tenantId,
      updated.repeat_group_id === null ? [] : [updated.repeat_group_id],
    );
    return toView(updated, employee, summaries);
  }
}
