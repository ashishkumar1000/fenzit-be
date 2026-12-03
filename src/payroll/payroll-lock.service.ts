import {
  ConflictException,
  HttpException,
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
import { isMonthKey } from './effective-dating';
import {
  internalError,
  requireTenant,
  validationError,
  writeAuditRow,
} from './payroll.helpers';
import {
  DIVISOR_CONVENTIONS,
  DivisorConvention,
} from './dto/payroll-settings.dto';
import { LockView } from './dto/payroll-lock.dto';
import { lockRefusal } from './lock-gate';
import { PayrollClock } from './payroll-clock.service';
import { readOwner } from './payroll-owner';
import { DEFAULT_DIVISOR } from './payroll-settings.service';
import { salaryMonthOf } from './salary-month';

interface LockRow {
  month: string;
  locked_by: string;
  locked_at: string;
  confirmation: Record<string, unknown>;
}

const asDivisor = (value: unknown): DivisorConvention | null =>
  DIVISOR_CONVENTIONS.includes(value as DivisorConvention)
    ? (value as DivisorConvention)
    : null;

/**
 * The permanent month lock (CAP-9; owner-only since 28-4). Only the company
 * owner can lock, only the salary month, and only once it has ended; the
 * rules and their sentences live in `lockRefusal` (lock-gate.ts), shared
 * with the month-status read. A month that never completed a run cannot be
 * locked, nor one with a run still queued or running, nor one whose last
 * run used a different divisor from today's setting. The lock saves the
 * company-local lock date on every payslip row of the month as its date of
 * issue. The confirmation echoes the permanence copy, the off-cycle remedy,
 * and the staged off-cycle lines the month still carries (23-9 lists them —
 * by lock time each is an orphan the admin can re-target to an unlocked
 * month). Zero database functions.
 */
@Injectable()
export class PayrollLockService {
  private readonly logger = new Logger(PayrollLockService.name);

  constructor(
    private readonly supabaseFactory: SupabaseClientFactory,
    private readonly pg: PgPoolFactory,
    private readonly clock: PayrollClock,
  ) {}

  /** The gate the other payroll services consult (enqueue, month status). */
  async isLocked(tenantId: string, month: string): Promise<boolean> {
    const { data, error } = await this.supabaseFactory
      .createAdmin()
      .from('payroll_month_locks')
      .select('month')
      .eq('tenant_id', tenantId)
      .eq('month', month)
      .maybeSingle<LockRow>();
    if (error) {
      this.logger.error('Failed to read the month lock:', { error });
      throw internalError('Failed to read the payroll lock state');
    }
    return data !== null;
  }

  async lock(user: RequestUser, month: string): Promise<LockView> {
    const tenantId = requireTenant(user);
    if (!isMonthKey(month)) {
      throw validationError('month must be a real month written as YYYY-MM');
    }
    // Company-local today: the ended check and the date of issue (28-4 D6).
    // Read before the transaction so no lock is held while it runs.
    const today = await this.clock.today(tenantId);

    // The decide+insert runs as ONE transaction holding the month's
    // payroll-run advisory key EXCLUSIVELY — the same key the run engine's
    // payslip-write transaction takes and the attendance date gate holds
    // shared. That order makes every interleaving safe: no run can enqueue
    // past the run read below and execute against a locked month (the engine
    // re-probes the lock inside its write tx), and no correction can commit
    // between this decision and the lock insert. The owner check, the month
    // rules and the divisor check all read inside it (SNR2).
    const row = await this.pg.withTransaction(async (tx) => {
      await tx.query(
        `select pg_advisory_xact_lock(hashtextextended($1::text, 0))`,
        [payrollRunAdvisoryKey(tenantId, month)],
      );

      const owner = await readOwner(tx, tenantId);
      const settings = await tx.query<{
        divisor_convention: string;
        first_salary_month: string | null;
      }>(
        `select divisor_convention, first_salary_month
           from public.payroll_settings
          where tenant_id = $1::uuid`,
        [tenantId],
      );
      const locks = await tx.query<{ month: string }>(
        `select month from public.payroll_month_locks
          where tenant_id = $1::uuid`,
        [tenantId],
      );
      // Latest finished run first; queued/running rows have no finish time.
      const runs = await tx.query<{ status: string; divisor: string | null }>(
        `select status, summary->>'divisor' as divisor
           from public.payroll_runs
          where tenant_id = $1::uuid and month = $2
          order by finished_at desc nulls last`,
        [tenantId, month],
      );

      const lockedMonths = new Set(locks.rows.map((r) => r.month));
      const firstSalaryMonth = settings.rows[0]?.first_salary_month ?? null;
      const latestCompleted = runs.rows.find((r) => r.status === 'completed');
      const refusal = lockRefusal({
        month,
        today,
        firstSalaryMonth,
        salaryMonth: salaryMonthOf(firstSalaryMonth, lockedMonths, today),
        callerId: user.userId,
        owner,
        locked: lockedMonths.has(month),
        runInFlight: runs.rows.some(
          (r) => r.status === 'queued' || r.status === 'running',
        ),
        hasCompletedRun: latestCompleted !== undefined,
        lastRunDivisor: asDivisor(latestCompleted?.divisor),
        divisor:
          asDivisor(settings.rows[0]?.divisor_convention) ?? DEFAULT_DIVISOR,
      });
      if (refusal) {
        throw new HttpException(
          { error_code: refusal.code, message: refusal.message },
          refusal.httpStatus,
        );
      }

      // The remedy line LISTS what the month already owes off-cycle (23-9):
      // every staged line by lock time is one the completed run did not
      // consume — orphaned, and re-targetable to an unlocked month.
      const stagedRes = await tx.query<{
        label: string;
        amount: string;
        tag: string;
        employee_name: string | null;
      }>(
        `select l.label, l.amount::text as amount, l.tag, u.name as employee_name
           from public.payroll_off_cycle_lines l
           join public.memberships m on m.id = l.membership_id
           join public.users u on u.id = m.user_id
          where l.tenant_id = $1::uuid and l.month = $2 and l.status = 'staged'
          order by l.created_at asc, l.id asc`,
        [tenantId, month],
      );
      const stagedLines = stagedRes.rows.map((r) => ({
        employee: r.employee_name ?? 'unknown employee',
        label: r.label,
        amount: r.amount,
        tag: r.tag,
      }));

      const confirmation = {
        statement: `${monthLabel(month)}'s payroll is now final — its payslips, deductions and attendance can no longer change`,
        permanence:
          'A lock cannot be undone — there is no unlock. Re-running the month and editing its payslips are refused from now on.',
        remedy:
          'If something is missing after the lock, stage it as an off-cycle line on the NEXT open month — a locked month cannot take new lines, but the next run can carry the money.',
        stagedOffCycleLines: stagedLines,
      };
      const inserted = await tx.query<LockRow>(
        `insert into public.payroll_month_locks
           (tenant_id, month, locked_by, confirmation)
         values ($1::uuid, $2, $3::uuid, $4::jsonb)
         on conflict (tenant_id, month) do nothing
         returning month, locked_by, locked_at, confirmation`,
        [tenantId, month, user.userId, JSON.stringify(confirmation)],
      );
      if (inserted.rows.length === 0) {
        // A concurrent lock won the (tenant_id, month) PK: answer the
        // winner's state instead of failing.
        throw new ConflictException({
          error_code: ErrorCode.PAYROLL_MONTH_LOCKED,
          message: `${monthLabel(month)} is already locked — a lock is permanent and cannot be undone`,
        });
      }
      // The date of issue (28-4 D7): same transaction as the lock row.
      await tx.query(
        `update public.payroll_payslips
            set issued_on = $3::date
          where tenant_id = $1::uuid and salary_period = $2`,
        [tenantId, month, today],
      );
      return inserted.rows[0];
    });

    // Best-effort, post-commit: an audit failure never undoes the lock.
    await writeAuditRow(
      this.supabaseFactory.createAdmin(),
      this.logger,
      'month lock',
      {
        actorId: user.userId,
        tenantId,
        action: 'payroll.month_locked',
        targetUser: null,
        details: { month, issuedOn: today },
      },
    );
    return this.toView(row);
  }

  /** The one month's lock — 404 while unlocked (month-status carries the
   *  boolean for the UI). */
  async get(user: RequestUser, month: string): Promise<LockView> {
    const tenantId = requireTenant(user);
    if (!isMonthKey(month)) {
      throw validationError('month must be a real month written as YYYY-MM');
    }
    const { data, error } = await this.supabaseFactory
      .createAdmin()
      .from('payroll_month_locks')
      .select('month, locked_by, locked_at, confirmation')
      .eq('tenant_id', tenantId)
      .eq('month', month)
      .maybeSingle<LockRow>();
    if (error) {
      this.logger.error('Failed to read the month lock:', { error });
      throw internalError('Failed to load the payroll lock');
    }
    if (!data) {
      throw new NotFoundException({
        error_code: ErrorCode.RESOURCE_NOT_FOUND,
        message: `${monthLabel(month)} is not locked`,
      });
    }
    return this.toView(data);
  }

  private toView(row: LockRow): LockView {
    return {
      month: row.month,
      lockedAt: row.locked_at,
      lockedBy: row.locked_by,
      confirmation: row.confirmation ?? {},
    };
  }
}
