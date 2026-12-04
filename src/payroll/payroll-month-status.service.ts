import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { ErrorCode } from '../common/enums/error-code.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { monthLabel } from '../common/month-label';
import { internalError, requireTenant } from './payroll.helpers';
import { isMonthKey } from './effective-dating';
import {
  DIVISOR_CONVENTIONS,
  DivisorConvention,
  PayrollMonthStatusView,
} from './dto/payroll-settings.dto';
import { PayrollClock } from './payroll-clock.service';
import { PayrollSettingsService } from './payroll-settings.service';
import { approveRefusal, lockRefusal } from './lock-gate';
import {
  countStagedExtras,
  countStagedExtrasNotInLastRun,
} from './staged-extras';
import { readOwner } from './payroll-owner';
import { monthEnd } from './run-window';
import {
  lockedRunMessage,
  reminderPhase,
  runRefusal,
  salaryMonthOf,
} from './salary-month';

/** Everything a salary-month decision reads, read once (28-3). */
export interface SalaryMonthFacts {
  /** Company-local today, YYYY-MM-DD (PayrollClock). */
  today: string;
  firstSalaryMonth: string | null;
  lockedMonths: Set<string>;
  salaryMonth: string;
  divisorConvention: DivisorConvention;
}

interface CompletedRunRow {
  month: string;
  approved_at: string | null;
  approved_by: string | null;
  status: string;
  summary: Record<string, unknown> | null;
}

/**
 * What one month looks like for payroll (28-3, SPEC CAP-8): the salary month
 * the company is on (`runnableMonth`), whether the asked month can be run
 * today and why not, the reminder phase, the salary month's loose ends, the
 * divisor setting and the divisor of the month's last completed run.
 * `cutoffDay`, `payDate` and `effectiveFrom` stay on the wire as null for
 * older consoles (SNR3). `firstPayrollMonth` carries the first salary month
 * and `notRunnableReason` says why a month has no Fenzit payroll history —
 * the payslip and off-cycle reads keep using both. Zero database functions;
 * explicit tenant filters.
 */
@Injectable()
export class PayrollMonthStatusService {
  private readonly logger = new Logger(PayrollMonthStatusService.name);

  constructor(
    private readonly supabaseFactory: SupabaseClientFactory,
    private readonly pg: PgPoolFactory,
    private readonly clock: PayrollClock,
    private readonly settings: PayrollSettingsService,
  ) {}

  /** The salary-month facts the run gate and month status share. */
  async facts(tenantId: string): Promise<SalaryMonthFacts> {
    const [today, settings, locksRead] = await Promise.all([
      this.clock.today(tenantId),
      this.settings.read(tenantId),
      this.supabaseFactory
        .createAdmin()
        .from('payroll_month_locks')
        .select('month')
        .eq('tenant_id', tenantId),
    ]);
    if (locksRead.error) {
      this.logger.error('Failed to read the month locks:', {
        error: locksRead.error,
      });
      throw internalError('Failed to load the payroll month status');
    }
    const lockedMonths = new Set(
      ((locksRead.data ?? []) as Array<{ month: string }>).map((r) => r.month),
    );
    return {
      today,
      firstSalaryMonth: settings.firstSalaryMonth,
      lockedMonths,
      salaryMonth: salaryMonthOf(
        settings.firstSalaryMonth,
        lockedMonths,
        today,
      ),
      divisorConvention: settings.divisorConvention,
    };
  }

  /** `monthParam` is YYYY-MM, or `current` for the salary month. */
  async monthStatus(
    user: RequestUser,
    monthParam: string,
  ): Promise<PayrollMonthStatusView> {
    const tenantId = requireTenant(user);
    if (monthParam !== 'current' && !isMonthKey(monthParam)) {
      throw new BadRequestException({
        error_code: ErrorCode.VALIDATION_ERROR,
        message: 'month must be a real month written as YYYY-MM, or current',
      });
    }
    const facts = await this.facts(tenantId);
    const month = monthParam === 'current' ? facts.salaryMonth : monthParam;

    // One pooled client carries the owner read and all three counts, sequentially:
    // month status sits on the employee payslip path, and opening two
    // transactions per call would starve the pool with its 5 slots.
    const [runsRead, monthContext] = await Promise.all([
      this.supabaseFactory
        .createAdmin()
        .from('payroll_runs')
        .select('month, status, summary, approved_at, approved_by')
        .eq('tenant_id', tenantId)
        .in('month', [...new Set([month, facts.salaryMonth])])
        .in('status', ['completed', 'queued', 'running'])
        .order('finished_at', { ascending: false }),
      this.pg.withTransaction(async (tx) => {
        const owner = await readOwner(tx, tenantId);
        const looseEnds = await this.looseEnds(
          tx,
          tenantId,
          facts.salaryMonth,
          facts.today,
        );
        const stagedExtras = await countStagedExtras(
          tx,
          tenantId,
          month,
          'Failed to load the payroll month status',
        );
        const stagedNotInLastRun = await countStagedExtrasNotInLastRun(
          tx,
          tenantId,
          month,
          'Failed to load the payroll month status',
        );
        return { owner, looseEnds, stagedExtras, stagedNotInLastRun };
      }),
    ]);
    const { owner, looseEnds, stagedExtras, stagedNotInLastRun } = monthContext;
    if (runsRead.error) {
      this.logger.error('Failed to read the completed runs:', {
        error: runsRead.error,
      });
      throw internalError('Failed to load the payroll month status');
    }
    const runRows = (runsRead.data ?? []) as unknown as CompletedRunRow[];
    const completed = runRows.filter((r) => r.status === 'completed');
    const runInFlight = runRows.some(
      (r) => r.month === month && r.status !== 'completed',
    );
    const lastDivisor = completed.find((r) => r.month === month)?.summary?.[
      'divisor'
    ];
    const locked = facts.lockedMonths.has(month);
    const runBlockedReason = locked
      ? lockedRunMessage(month)
      : (runRefusal(
          month,
          facts.firstSalaryMonth,
          facts.salaryMonth,
          facts.today,
        )?.message ?? null);
    const first = facts.firstSalaryMonth;
    const lastRunDivisor = DIVISOR_CONVENTIONS.includes(
      lastDivisor as DivisorConvention,
    )
      ? (lastDivisor as DivisorConvention)
      : null;
    // The same rule book the lock itself uses (28-4): the button state and
    // the real refusal cannot disagree.
    const latestRun = completed.find((r) => r.month === month);
    const hasCompletedRun = latestRun !== undefined;
    const gateInput = {
      month,
      today: facts.today,
      firstSalaryMonth: first,
      salaryMonth: facts.salaryMonth,
      callerId: user.userId,
      owner,
      locked,
      runInFlight,
      hasCompletedRun,
      lastRunDivisor,
      divisor: facts.divisorConvention,
      stagedExtras,
      latestRunApproved: latestRun?.approved_at != null,
    };
    const refusal = lockRefusal(gateInput);
    // 28-19: an extra added after the run demotes "approved" to pending until
    // the month is run again; the stored stamp stays (cancelling it restores).
    const stampedApproved = latestRun?.approved_at != null;
    const approvedState = stampedApproved && stagedNotInLastRun === 0;
    const approverId = latestRun?.approved_by ?? null;
    const approverName = approverId ? await this.userName(approverId) : null;
    const approval = {
      state: !hasCompletedRun
        ? ('none' as const)
        : approvedState
          ? ('approved' as const)
          : ('pending' as const),
      approvedAt: approvedState ? (latestRun?.approved_at ?? null) : null,
      approvedByName: approvedState ? approverName : null,
      canApprove: !approvedState && approveRefusal(gateInput) === null,
    };

    return {
      month,
      runnableMonth: facts.salaryMonth,
      canRun: runBlockedReason === null,
      runBlockedReason,
      reminderPhase: reminderPhase(
        facts.salaryMonth,
        facts.today,
        completed.some((r) => r.month === facts.salaryMonth),
      ),
      pendingLeaveRequests: looseEnds.pendingLeaveRequests,
      missingCheckouts: looseEnds.missingCheckouts,
      divisorConvention: facts.divisorConvention,
      lastRunDivisor,
      approval,
      canLock: refusal === null,
      lockBlockedReason: refusal?.message ?? null,
      stagedExtras: {
        count: stagedExtras,
        // Added after the month's last completed run — a line the run skipped
        // was created before it, so it is not counted here (28-15).
        // Two separate reads: never report more than the total.
        notInLastRun: hasCompletedRun
          ? Math.min(stagedNotInLastRun, stagedExtras)
          : 0,
      },
      ownerName: owner ? owner.name?.trim() || 'the company owner' : null,
      cutoffDay: null,
      payDate: null,
      effectiveFrom: null,
      locked,
      firstPayrollMonth: first,
      notRunnableReason:
        first === null
          ? 'No salary has been run in Fenzit yet'
          : month < first
            ? `${monthLabel(month)} was paid outside Fenzit — the first salary month is ${monthLabel(first)}`
            : null,
    };
  }

  private async userName(userId: string): Promise<string | null> {
    const { data, error } = await this.supabaseFactory
      .createAdmin()
      .from('users')
      .select('name')
      .eq('id', userId)
      .maybeSingle<{ name: string | null }>();
    if (error) {
      // Display only: a failed name lookup never fails the month status.
      this.logger.error('Failed to read the approver name:', { error });
      return null;
    }
    return data?.name?.trim() || null;
  }

  /**
   * The salary month's loose ends (SR8): leave requests with a pending day
   * in the month, and past days with a check-in but no check-out. Effective
   * instants follow the day-status engine: a live day override's manual
   * time wins over the GPS record, and a status correction settles the day.
   */
  private async looseEnds(
    tx: PoolClient,
    tenantId: string,
    salaryMonth: string,
    today: string,
  ): Promise<{ pendingLeaveRequests: number; missingCheckouts: number }> {
    const from = `${salaryMonth}-01`;
    const to = monthEnd(salaryMonth);
    try {
      const pending = await tx.query<{ n: number }>(
        `select count(distinct d.leave_request_id)::int as n
           from public.leave_request_days d
          where d.tenant_id = $1::uuid
            and d.state = 'pending'
            and d.leave_date between $2::date and $3::date`,
        [tenantId, from, to],
      );
      const missing = await tx.query<{ n: number }>(
        `select count(*)::int as n
           from public.attendance_records r
           join public.memberships m
             on m.user_id = r.employee_id
            and m.tenant_id = r.tenant_id
            and m.role = 'employee'
            and m.status = 'active'
           left join public.attendance_day_overrides o
             on o.tenant_id = r.tenant_id
            and o.employee_id = r.employee_id
            and o.work_date = r.work_date
            and o.deleted_at is null
          where r.tenant_id = $1::uuid
            and r.work_date between $2::date and $3::date
            and r.work_date < $4::date
            and o.status is null
            and coalesce(o.manual_checkout_at, r.checkout_at) is null`,
        [tenantId, from, to, today],
      );
      return {
        pendingLeaveRequests: pending.rows[0]?.n ?? 0,
        missingCheckouts: missing.rows[0]?.n ?? 0,
      };
    } catch (error: unknown) {
      this.logger.error('Failed to count the salary month loose ends:', {
        error,
      });
      throw internalError('Failed to load the payroll month status');
    }
  }
}
