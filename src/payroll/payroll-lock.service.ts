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
import { LockView } from './dto/payroll-lock.dto';
import { lockRefusal } from './lock-gate';
import { readGateFacts } from './lock-facts';
import { PayrollClock } from './payroll-clock.service';

interface LockRow {
  month: string;
  locked_by: string;
  locked_at: string;
  confirmation: Record<string, unknown>;
}

/**
 * The permanent month lock (CAP-9; owner-only since 28-4). Only the company
 * owner can lock, only the salary month, and only once it has ended; the
 * rules and their sentences live in `lockRefusal` (lock-gate.ts), shared
 * with the month-status read. A month that never completed a run cannot be
 * locked, nor one with a run still queued or running, nor one whose last
 * run used a different divisor from today's setting, nor one that still
 * holds a Staged extra payment (28-11: run again so it is included, or
 * cancel it). The lock saves the company-local lock date on every payslip
 * row of the month as its date of issue. The confirmation echoes the
 * permanence copy and the extra-payment remedy; its staged list stays empty
 * because the lock refuses before it. Zero database functions.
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
    // shared. That order makes the money safe: a run that enqueues meanwhile
    // is failed by the engine's own lock re-probe inside its write tx (never
    // written against a locked month), and no correction can commit between
    // this decision and the lock insert. The owner check, the month
    // rules and the divisor check all read inside it (SNR2).
    const row = await this.pg.withTransaction(async (tx) => {
      await tx.query(
        `select pg_advisory_xact_lock(hashtextextended($1::text, 0))`,
        [payrollRunAdvisoryKey(tenantId, month)],
      );

      const { input } = await readGateFacts(tx, {
        tenantId,
        month,
        today,
        callerId: user.userId,
        failure: 'Failed to lock the payroll month',
      });
      const refusal = lockRefusal(input);
      if (refusal) {
        throw new HttpException(
          { error_code: refusal.code, message: refusal.message },
          refusal.httpStatus,
        );
      }

      const confirmation = {
        statement: `${monthLabel(month)}'s payroll is now final — its payslips, deductions and attendance can no longer change`,
        permanence:
          'A lock cannot be undone — there is no unlock. Re-running the month and editing its payslips are refused from now on.',
        remedy:
          "If something is missing after the lock, add it as an extra payment in the next salary month — a locked month cannot take new extra payments, and that month's run will pay it.",
        // Always empty since 28-11: the lock refuses while a line is staged.
        // Kept so older consoles that read the key do not break.
        stagedOffCycleLines: [],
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
