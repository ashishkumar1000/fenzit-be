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
  CreateOffCycleLineDto,
  OffCycleLineView,
  UpdateOffCycleLineDto,
} from './dto/payroll-offcycle.dto';
import { PayrollMonthStatusService } from './payroll-month-status.service';
import { PayrollLockService } from './payroll-lock.service';
import {
  assertAddableMonth,
  assertAmount,
  assertEditableMonth,
  assertLabel,
  assertMonthShape,
  assertMonthUnlocked,
  assertNoRunInProgress,
  assertRecoveryFits,
  loadActiveEmployee,
  storedTag,
} from './offcycle-validation';
import {
  employeeNames,
  isUniqueViolation,
  LINE_COLUMNS,
  LineRow,
  toView,
} from './offcycle-rows';
import {
  internalError,
  requireTenant,
  validationError,
  writeAuditRow,
} from './payroll.helpers';

/**
 * The off-cycle staging surface (CAP-10, story 23-9): company admins add a
 * one-off line for a specific employee in the current salary month (28-7) —
 * a positive earning (bonus, arrear, correction; wage tag joins the PF base)
 * or a negative recovery (server-side employer-liability acknowledgment). A
 * line is staged until a run lands it on the month's payslips; a line the run
 * skips stays staged — orphaned, listed in the run summary and the lock
 * confirmation, re-targetable to any unlocked month (staged-only edits).
 *
 * Serialization: create and update take the month's payroll-run advisory
 * key EXCLUSIVELY (the same key the run engine's write tx and the lock
 * service hold) — edits wait out an in-flight run's write instead of racing
 * it, and no staging can slip between a lock decision and its insert. The
 * engine's staged → applied flip works from the exact ids its computation
 * captured, so a line staged mid-run simply stays staged for the next run.
 * Zero database functions.
 */
@Injectable()
export class PayrollOffCycleService {
  private readonly logger = new Logger(PayrollOffCycleService.name);

  constructor(
    private readonly supabaseFactory: SupabaseClientFactory,
    private readonly pg: PgPoolFactory,
    private readonly monthStatus: PayrollMonthStatusService,
    private readonly lockService: PayrollLockService,
  ) {}

  async create(
    user: RequestUser,
    dto: CreateOffCycleLineDto,
  ): Promise<OffCycleLineView> {
    const tenantId = requireTenant(user);
    // Check order (28-7 D3/D4/D6): shape -> month rule -> employee -> then,
    // inside the advisory-keyed tx: lock re-check -> run in progress -> insert.
    assertAmount(dto.amount, dto.acknowledged === true);
    assertLabel(dto.label);
    assertMonthShape(dto.month);
    assertAddableMonth(await this.monthStatus.facts(tenantId), dto.month);
    const employee = await loadActiveEmployee(
      this.supabaseFactory.createAdmin(),
      this.logger,
      tenantId,
      dto.membershipId,
      dto.month,
    );

    // The insert runs under the month's advisory key with the lock
    // re-checked inside — a lock decided concurrently wins cleanly.
    const created = await this.pg
      .withTransaction(async (tx) => {
        await tx.query(
          `select pg_advisory_xact_lock(hashtextextended($1::text, 0))`,
          [payrollRunAdvisoryKey(tenantId, dto.month)],
        );
        await assertMonthUnlocked(tx, tenantId, dto.month);
        await assertNoRunInProgress(tx, tenantId, dto.month);
        // Only a recovery can break the limit; a positive add never worsens
        // an existing breach (28-8 D2).
        if (dto.amount < 0) {
          await assertRecoveryFits(tx, tenantId, dto.membershipId, dto.month, {
            add: [{ amount: dto.amount }],
          });
        }
        const res = await tx.query<LineRow>(
          `insert into public.payroll_off_cycle_lines
           (tenant_id, membership_id, month, label, amount, tag, acknowledged, created_by)
         values ($1::uuid, $2::uuid, $3, btrim($4), $5, $6, $7, $8::uuid)
         returning ${LINE_COLUMNS}`,
          [
            tenantId,
            dto.membershipId,
            dto.month,
            dto.label,
            dto.amount.toFixed(2),
            storedTag(dto.amount, dto.tag),
            dto.amount < 0,
            user.userId,
          ],
        );
        if (res.rows.length === 0) {
          throw internalError('Failed to add the extra payment');
        }
        return res.rows[0];
      })
      .catch((e: unknown) => {
        if (isUniqueViolation(e)) {
          throw new ConflictException({
            error_code: ErrorCode.DUPLICATE_RESOURCE,
            message: `${employee.name ?? 'This employee'} already has an extra payment called "${dto.label.trim()}" for ${monthLabel(dto.month)}`,
          });
        }
        throw e;
      });

    // Best-effort, post-commit: an audit failure never undoes the staging.
    await writeAuditRow(
      this.supabaseFactory.createAdmin(),
      this.logger,
      'off-cycle staging',
      {
        actorId: user.userId,
        tenantId,
        action: 'payroll.offcycle_staged',
        targetUser: employee.userId,
        details: {
          month: dto.month,
          label: dto.label.trim(),
          amount: dto.amount,
          tag: storedTag(dto.amount, dto.tag),
          acknowledged: dto.amount < 0,
        },
      },
    );
    return toView(created, employee);
  }

  async list(
    user: RequestUser,
    month?: string,
    membershipId?: string,
  ): Promise<OffCycleLineView[]> {
    const tenantId = requireTenant(user);
    const admin = this.supabaseFactory.createAdmin();
    let query = admin
      .from('payroll_off_cycle_lines')
      .select(LINE_COLUMNS)
      .eq('tenant_id', tenantId)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false });
    if (membershipId) query = query.eq('membership_id', membershipId);
    if (month) {
      assertMonthShape(month); // one month rule for every read and write
      query = query.eq('month', month); // a month read is uncapped (XP-1 F-8)
    } else {
      query = query.limit(200); // the all-months read keeps its cap
    }
    const { data, error } = await query;
    if (error) {
      this.logger.error('Failed to read the extra payments:', { error });
      throw internalError('Failed to load the extra payments');
    }
    const rows = (data ?? []) as unknown as LineRow[];
    const names = await employeeNames(
      admin,
      this.logger,
      tenantId,
      rows.map((r) => r.membership_id),
    );
    return rows.map((r) => toView(r, names.get(r.membership_id) ?? null));
  }

  /**
   * Staged-only edits (CAP-10): re-target the month (the orphan remedy —
   * the CURRENT month may be locked, the target's state is what gates),
   * fix the amount/label/tag, or move the line to the right employee.
   * Applied lines are immutable — the money already sits on payslips.
   */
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
      this.logger.error('Failed to read the off-cycle line:', { error });
      throw internalError('Failed to update the off-cycle line');
    }
    if (!line) {
      throw new NotFoundException({
        error_code: ErrorCode.RESOURCE_NOT_FOUND,
        message: 'No off-cycle line with that id in your company',
      });
    }
    if (line.status === 'applied') {
      // The house payroll validation answer (422): the request is valid
      // shape but the line is immutable — not a month-lock conflict.
      throw validationError(
        'This line already sits on its month payslips — stage a new line for any further change',
      );
    }

    const month = dto.month ?? line.month;
    const membershipId = dto.membershipId ?? line.membership_id;
    // An unchanged amount keeps the acknowledgment the line already holds
    // (create enforced it) — only a NEW negative amount re-asks for it.
    // Without this, every label/month/employee edit of a recovery line —
    // including the orphan re-target remedy — would 422.
    const amount = dto.amount ?? Number(line.amount);
    const acknowledged =
      dto.acknowledged === true || (dto.amount === undefined && amount < 0);
    assertAmount(amount, acknowledged);
    assertLabel(dto.label);
    await assertEditableMonth(this.pg, this.monthStatus, user, tenantId, month);
    const employee = await loadActiveEmployee(
      admin,
      this.logger,
      tenantId,
      membershipId,
      month,
    );

    // Both months the edit touches, keyed in sorted order (no deadlock),
    // exclusively: a re-target waits out both months' in-flight writes.
    const months = [...new Set([line.month, month])].sort();
    const updated = await this.pg
      .withTransaction(async (tx) => {
        for (const m of months) {
          await tx.query(
            `select pg_advisory_xact_lock(hashtextextended($1::text, 0))`,
            [payrollRunAdvisoryKey(tenantId, m)],
          );
        }
        // Re-read under the keys with the row locked: a concurrent editor's
        // retarget (a different month/employee than the stale pre-tx read)
        // is a conflict — refusing beats clobbering their write.
        const fresh = await tx.query<{
          status: string;
          month: string;
          membership_id: string;
          amount: string;
          tag: string;
          label: string;
        }>(
          `select status, month, membership_id, amount::text as amount, tag, label
          from public.payroll_off_cycle_lines
          where id = $1::uuid and tenant_id = $2::uuid for update`,
          [id, tenantId],
        );
        if (fresh.rows.length === 0) {
          throw new NotFoundException({
            error_code: ErrorCode.RESOURCE_NOT_FOUND,
            message: 'No off-cycle line with that id in your company',
          });
        }
        const freshRow = fresh.rows[0];
        const freshAmount = Number(freshRow.amount);
        const freshTag = freshRow.tag as 'wage' | 'bonus';
        if (freshRow.status !== 'staged') {
          throw validationError(
            'This line already sits on its month payslips — stage a new line for any further change',
          );
        }
        if (
          freshRow.month !== line.month ||
          freshRow.membership_id !== line.membership_id
        ) {
          throw new ConflictException({
            error_code: ErrorCode.OFFCYCLE_LINE_CHANGED,
            message:
              'This line was re-targeted while you were editing it — reload it and try again',
          });
        }
        await assertMonthUnlocked(tx, tenantId, month);
        // Recovery rules (28-8): validate the RESULT from the fresh, locked
        // row, never the stale pre-tx copy.
        const resultAmount = dto.amount ?? freshAmount;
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
                  and role = 'employee' and status = 'active'`,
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
            dto.label ?? freshRow.label,
            resultAmount.toFixed(2),
            storedTag(resultAmount, dto.tag ?? freshTag),
            resultAmount < 0,
            tenantId,
          ],
        );
        if (res.rows.length === 0) {
          throw new NotFoundException({
            error_code: ErrorCode.RESOURCE_NOT_FOUND,
            message: 'No off-cycle line with that id in your company',
          });
        }
        return res.rows[0];
      })
      .catch((e: unknown) => {
        if (isUniqueViolation(e)) {
          throw new ConflictException({
            error_code: ErrorCode.DUPLICATE_RESOURCE,
            message:
              'An off-cycle line with this label already exists for this employee and month',
          });
        }
        throw e;
      });

    // Best-effort, post-commit: an audit failure never undoes the edit.
    await writeAuditRow(
      this.supabaseFactory.createAdmin(),
      this.logger,
      'off-cycle edit',
      {
        actorId: user.userId,
        tenantId,
        action: 'payroll.offcycle_updated',
        targetUser: employee.userId,
        details: {
          id,
          old: {
            membershipId: line.membership_id,
            month: line.month,
            label: line.label,
            amount: Number(line.amount),
            tag: line.tag,
          },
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
    return toView(updated, employee);
  }

  /**
   * Cancel a staged line (owner decision, code review 2026-11-18): a line
   * staged by mistake can be withdrawn while its month is unlocked — the
   * run never sees it. Applied lines are immutable, as on update.
   */
  async remove(user: RequestUser, id: string): Promise<void> {
    const tenantId = requireTenant(user);
    const admin = this.supabaseFactory.createAdmin();
    const { data: line, error } = await admin
      .from('payroll_off_cycle_lines')
      .select('id, membership_id, month, label, amount, status')
      .eq('id', id)
      .eq('tenant_id', tenantId)
      .maybeSingle<LineRow>();
    if (error) {
      this.logger.error('Failed to read the off-cycle line:', { error });
      throw internalError('Failed to cancel the off-cycle line');
    }
    if (!line) {
      throw new NotFoundException({
        error_code: ErrorCode.RESOURCE_NOT_FOUND,
        message: 'No off-cycle line with that id in your company',
      });
    }
    if (line.status === 'applied') {
      throw validationError(
        'This line already sits on its month payslips — it cannot be cancelled',
      );
    }

    await this.pg.withTransaction(async (tx) => {
      await tx.query(
        `select pg_advisory_xact_lock(hashtextextended($1::text, 0))`,
        [payrollRunAdvisoryKey(tenantId, line.month)],
      );
      await assertMonthUnlocked(tx, tenantId, line.month);
      const res = await tx.query<{ id: string }>(
        `delete from public.payroll_off_cycle_lines
          where id = $1::uuid and tenant_id = $2::uuid and status = 'staged'
          returning id`,
        [id, tenantId],
      );
      if (res.rows.length === 0) {
        throw new NotFoundException({
          error_code: ErrorCode.RESOURCE_NOT_FOUND,
          message: 'No off-cycle line with that id in your company',
        });
      }
    });

    // Best-effort, post-commit: an audit failure never undoes the cancel.
    await writeAuditRow(
      this.supabaseFactory.createAdmin(),
      this.logger,
      'off-cycle cancel',
      {
        actorId: user.userId,
        tenantId,
        action: 'payroll.offcycle_cancelled',
        targetUser: null,
        details: {
          id,
          month: line.month,
          label: line.label,
          amount: Number(line.amount),
        },
      },
    );
  }
}
