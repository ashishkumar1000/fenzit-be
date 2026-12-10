import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { ErrorCode } from '../common/enums/error-code.enum';
import { isMonthKey } from './effective-dating';
import { PayrollMonthStatusService } from './payroll-month-status.service';
import { PayrollSettingsService } from './payroll-settings.service';
import {
  internalError,
  requireTenant,
  validationError,
} from './payroll.helpers';
import {
  PayrollRunSummaryView,
  PostPayrollRunDto,
  PayrollRunView,
} from './dto/payroll-run.dto';
import { PayrollRunEngineService } from './payroll-run-engine.service';
import { lockedRunMessage, runRefusal, salaryMonthOf } from './salary-month';

interface RunRow {
  id: string;
  month: string;
  status: string;
  summary: PayrollRunSummaryView | null;
  error_message: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string | null;
  approved_by: string | null;
  approved_at: string | null;
}

const RUN_COLUMNS =
  'id, month, status, summary, error_message, started_at, finished_at, created_at, approved_by, approved_at';

const STALE_RUNNING_MS = 15 * 60 * 1000;

/**
 * The run lifecycle (CAP-3): any company admin enqueues the salary month, the
 * engine executes it in-process, the status polls. One month at a time
 * (28-3, CAP-8): the permanent month lock (23-7), a month before the first
 * salary month, a month that has not ended (tenant time) and a month after
 * the salary month each refuse in plain English with zero payslips written.
 * The company's first run saves its first salary month. A
 * queued or running run for the month
 * is returned as-is (idempotent enqueue); a stale running row (an executor
 * that died) is reclaimed so the retry path never wedges.
 */
@Injectable()
export class PayrollRunService {
  private readonly logger = new Logger(PayrollRunService.name);

  constructor(
    private readonly supabaseFactory: SupabaseClientFactory,
    private readonly engine: PayrollRunEngineService,
    private readonly monthStatus: PayrollMonthStatusService,
    private readonly settings: PayrollSettingsService,
  ) {}

  async enqueue(
    user: RequestUser,
    dto: PostPayrollRunDto,
  ): Promise<PayrollRunView> {
    const tenantId = requireTenant(user);
    if (!isMonthKey(dto.month)) {
      throw validationError('month must be a real month written as YYYY-MM');
    }
    const admin = this.supabaseFactory.createAdmin();

    // One month at a time (28-3, CAP-8). The permanent lock (23-7) first: a
    // locked month's payslips are final — no re-run, ever.
    const facts = await this.monthStatus.facts(tenantId);
    if (facts.lockedMonths.has(dto.month)) {
      throw new ConflictException({
        error_code: ErrorCode.PAYROLL_MONTH_LOCKED,
        message: lockedRunMessage(dto.month),
      });
    }
    // Only the salary month, and only once it has ended (tenant time).
    const refusal = runRefusal(
      dto.month,
      facts.firstSalaryMonth,
      facts.salaryMonth,
      facts.today,
    );
    if (refusal) {
      throw new ConflictException({
        error_code: refusal.code,
        message: refusal.message,
      });
    }
    // The company's first run saves its first salary month; it never moves.
    // If a concurrent first run saved a different month, re-check against
    // the stored one.
    if (facts.firstSalaryMonth === null) {
      const first = await this.settings.claimFirstSalaryMonth(
        tenantId,
        dto.month,
      );
      const again = runRefusal(
        dto.month,
        first,
        salaryMonthOf(first, facts.lockedMonths, facts.today),
        facts.today,
      );
      if (again) {
        throw new ConflictException({
          error_code: again.code,
          message: again.message,
        });
      }
    }

    // Idempotent enqueue + stale reclaim.
    const existing = await admin
      .from('payroll_runs')
      .select(RUN_COLUMNS)
      .eq('tenant_id', tenantId)
      .eq('month', dto.month)
      .in('status', ['queued', 'running'])
      .order('created_at', { ascending: false })
      .maybeSingle<RunRow>();
    if (existing.error) {
      this.logger.error('Failed to read the existing runs:', {
        error: existing.error,
      });
      throw internalError('Failed to start the payroll run');
    }
    if (existing.data) {
      const row = existing.data;
      // A wedged run (the executor died) must never block the month
      // forever: a running run stale past the lease, or a queued run that
      // was never claimed, is failed so the retry path can proceed.
      const staleRunning =
        row.status === 'running' &&
        row.started_at !== null &&
        Date.now() - new Date(row.started_at).getTime() > STALE_RUNNING_MS;
      const staleQueued =
        row.status === 'queued' &&
        row.created_at !== null &&
        Date.now() - new Date(row.created_at).getTime() > STALE_RUNNING_MS;
      if (staleRunning || staleQueued) {
        await admin
          .from('payroll_runs')
          .update({
            status: 'failed',
            finished_at: new Date().toISOString(),
            error_message:
              'the run executor stopped before finishing — re-run to retry',
            updated_at: new Date().toISOString(),
          })
          .eq('id', row.id)
          .eq('status', row.status);
      } else {
        return this.toView(row);
      }
    }

    const { data: run, error } = await admin
      .from('payroll_runs')
      .insert({
        tenant_id: tenantId,
        month: dto.month,
        status: 'queued',
        initiated_by: user.userId,
      })
      .select(RUN_COLUMNS)
      .single<RunRow>();
    if (error) {
      // The partial unique (one ACTIVE run per tenant-month) raced a
      // concurrent enqueue: return the winner instead of failing.
      if (error.code === '23505') {
        const winner = await admin
          .from('payroll_runs')
          .select(RUN_COLUMNS)
          .eq('tenant_id', tenantId)
          .eq('month', dto.month)
          .in('status', ['queued', 'running'])
          .maybeSingle<RunRow>();
        if (winner.data) {
          return this.toView(winner.data);
        }
      }
      this.logger.error('Failed to enqueue the run:', { error });
      throw internalError('Failed to start the payroll run');
    }

    // Fire-and-forget: the executor claims the row itself (queued → running)
    // and reports completed|failed; the API answers as soon as it is queued.
    void this.engine
      .executeRun(run.id, tenantId, dto.month)
      .catch((e: unknown) => {
        this.logger.error(
          `Run ${run.id} executor exited with an error: ${e instanceof Error ? e.message : 'unknown'}`,
        );
      });

    return this.toView(run);
  }

  async status(user: RequestUser, runId: string): Promise<PayrollRunView> {
    const tenantId = requireTenant(user);
    const { data, error } = await this.supabaseFactory
      .createAdmin()
      .from('payroll_runs')
      .select(RUN_COLUMNS)
      .eq('tenant_id', tenantId)
      .eq('id', runId)
      .maybeSingle<RunRow>();
    if (error) {
      this.logger.error('Failed to read the run:', { error });
      throw internalError('Failed to load the payroll run');
    }
    if (!data) {
      throw new NotFoundException({
        error_code: ErrorCode.RESOURCE_NOT_FOUND,
        message: 'No payroll run with that id in your company',
      });
    }
    return this.toView(
      data,
      await this.approverNames([data]),
      await this.lockedMonths(tenantId, [data.month]),
    );
  }

  async list(user: RequestUser): Promise<PayrollRunView[]> {
    const tenantId = requireTenant(user);
    const { data, error } = await this.supabaseFactory
      .createAdmin()
      .from('payroll_runs')
      .select(RUN_COLUMNS)
      .eq('tenant_id', tenantId)
      .order('created_at', { ascending: false })
      .limit(50);
    if (error) {
      this.logger.error('Failed to list the runs:', { error });
      throw internalError('Failed to load the payroll runs');
    }
    const rows = (data ?? []) as unknown as RunRow[];
    const names = await this.approverNames(rows);
    const locked = await this.lockedMonths(
      tenantId,
      rows.map((r) => r.month),
    );
    return rows.map((r) => this.toView(r, names, locked));
  }

  /** Which of these months the company has locked (one read, plain table query). */
  private async lockedMonths(
    tenantId: string,
    months: string[],
  ): Promise<Set<string>> {
    const distinct = [...new Set(months)];
    if (distinct.length === 0) return new Set();
    const { data, error } = await this.supabaseFactory
      .createAdmin()
      .from('payroll_month_locks')
      .select('month')
      .eq('tenant_id', tenantId)
      .in('month', distinct);
    if (error) {
      this.logger.error('Failed to read the month locks:', { error });
      throw internalError('Failed to load the payroll runs');
    }
    return new Set(
      ((data ?? []) as Array<{ month: string }>).map((r) => r.month),
    );
  }

  /** One batched lookup for the approvers' names (no N+1 across 50 rows). */
  private async approverNames(rows: RunRow[]): Promise<Map<string, string>> {
    const ids = [...new Set(rows.map((r) => r.approved_by).filter((x) => x))];
    if (ids.length === 0) return new Map();
    const { data, error } = await this.supabaseFactory
      .createAdmin()
      .from('users')
      .select('id, name')
      .in('id', ids as string[]);
    if (error) {
      this.logger.error('Failed to read the approvers:', { error });
      return new Map();
    }
    return new Map(
      ((data ?? []) as Array<{ id: string; name: string | null }>).map((u) => [
        u.id,
        u.name?.trim() || 'the company owner',
      ]),
    );
  }

  private toView(
    row: RunRow,
    names: Map<string, string> = new Map(),
    locked: Set<string> = new Set(),
  ): PayrollRunView {
    return {
      id: row.id,
      month: row.month,
      status: row.status,
      // A run stored before totals existed answers without the key; the view
      // promises null, so say null rather than leaving it absent.
      summary:
        row.summary === null
          ? null
          : { ...row.summary, totals: row.summary.totals ?? null },
      errorMessage: row.error_message,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      approvedBy: row.approved_by,
      approvedByName: row.approved_by
        ? (names.get(row.approved_by) ?? null)
        : null,
      approvedAt: row.approved_at,
      monthLocked: locked.has(row.month),
    };
  }
}
