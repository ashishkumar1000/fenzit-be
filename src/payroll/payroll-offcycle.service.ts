import { assertMayEditPay } from '../members/write-guard';
import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { payrollRunAdvisoryKey } from '../common/pg/advisory-keys';
import { ErrorCode } from '../common/enums/error-code.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { monthLabel } from '../common/month-label';
import {
  CreateOffCycleLineDto,
  OffCycleLineView,
} from './dto/payroll-offcycle.dto';
import { PayrollMonthStatusService } from './payroll-month-status.service';
import {
  assertAddableMonth,
  assertAmount,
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
import { repeatSummaries } from './offcycle-repeat';
import { recoveredAmounts } from './offcycle-run';
import { internalError, requireTenant, writeAuditRow } from './payroll.helpers';

/**
 * The off-cycle staging surface (CAP-10, story 23-9): company admins add a
 * one-off line for a specific employee in the current salary month (28-7) —
 * a positive earning (bonus, arrear, correction; wage tag joins the PF base)
 * or a negative recovery (server-side employer-liability acknowledgment). A
 * line is staged until a run lands it on the month's payslips; a line the run
 * skips stays staged — orphaned, listed in the run summary and the lock
 * confirmation, re-targetable to the current salary month (staged-only
 * edits; 28-7 and 28-9).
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
        await assertMayEditPay(tx, tenantId, user, employee.userId);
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
    return toView(created, employee, new Map());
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
    const groupIds = [
      ...new Set(
        rows
          .map((r) => r.repeat_group_id)
          .filter((id): id is string => id !== null),
      ),
    ];
    const summaries = await repeatSummaries(this.pg, tenantId, groupIds);
    const views = rows.map((r) =>
      toView(r, names.get(r.membership_id) ?? null, summaries),
    );
    const recovered = await recoveredAmounts(
      admin,
      this.logger,
      tenantId,
      rows.map((r) => ({
        id: r.id,
        membershipId: r.membership_id,
        month: r.month,
        amount: Number(r.amount),
        status: r.status,
      })),
    );
    for (const view of views) {
      if (recovered.has(view.id)) {
        view.recoveredAmount = recovered.get(view.id) ?? null;
      }
    }
    return views;
  }
}
