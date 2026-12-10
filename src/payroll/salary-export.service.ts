import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { ErrorCode } from '../common/enums/error-code.enum';
import { monthLabel } from '../common/month-label';
import { isMonthKey } from './effective-dating';
import type { PayslipRow } from './dto/payroll-payslip.dto';
import {
  buildSalaryExport,
  runFactsFrom,
  type SalaryRunFacts,
} from './salary-export';
import { salaryExportXlsx } from './salary-export.xlsx';
import {
  internalError,
  requireTenant,
  validationError,
} from './payroll.helpers';
import { PAYSLIP_COLUMNS } from './payroll-payslips.service';

export interface SalaryExportFile {
  file: Buffer;
  filename: string;
}

/** Rows per payslip page (PostgREST caps one read at 1000 rows). */
const PAGE = 1000;

interface RunSummaryRow {
  summary: unknown;
  started_at: string | null;
  finished_at: string | null;
}

/**
 * GET /payroll/payslips/export — the month's salary data as an .xlsx, built
 * from the saved payslips (never recomputed) plus the run's own summary, so
 * the owner reviews exactly what the employees were given. Read-only; plain
 * table reads, every one tenant-filtered.
 */
@Injectable()
export class PayrollSalaryExportService {
  private readonly logger = new Logger(PayrollSalaryExportService.name);

  constructor(private readonly supabaseFactory: SupabaseClientFactory) {}

  /** Every slip of the month, paged — the file must hold the whole month,
   *  not PostgREST's first page. The count is read once and checked against
   *  what came back: a lower row cap must fail loudly, never ship a partial
   *  month whose Summary claims to be whole. */
  private async readSlips(
    admin: ReturnType<SupabaseClientFactory['createAdmin']>,
    tenantId: string,
    month: string,
  ): Promise<PayslipRow[]> {
    const out: PayslipRow[] = [];
    let expected: number | null = null;
    for (let from = 0; ;) {
      const { data, error, count } = await admin
        .from('payroll_payslips')
        .select(PAYSLIP_COLUMNS, from === 0 ? { count: 'exact' } : undefined)
        .eq('tenant_id', tenantId)
        .eq('salary_period', month)
        // slip_number has no unique index, so it needs a tie-break to keep
        // paging stable.
        .order('slip_number', { ascending: true })
        .order('id', { ascending: true })
        .range(from, from + PAGE - 1);
      if (error) {
        this.logger.error('Failed to read payslips for the salary export:', {
          error,
        });
        throw internalError('Failed to build the salary file');
      }
      if (from === 0) expected = count;
      const page = (data ?? []) as unknown as PayslipRow[];
      out.push(...page);
      // Advance by what came back, never by PAGE: if the server caps a read
      // lower than PAGE, stepping by PAGE would skip rows.
      from += page.length;
      if (page.length < PAGE) {
        if (expected !== null && out.length !== expected) {
          this.logger.error(
            'Salary export read fewer slips than the month holds',
            { expected, read: out.length },
          );
          throw internalError('Failed to build the salary file');
        }
        return out;
      }
    }
  }

  /** The month's latest completed run — its employees, skips and messages
   *  explain the gaps in the file. A month without one still exports; the
   *  summary then leaves those facts blank instead of claiming zero. */
  private async readRunFacts(
    admin: ReturnType<SupabaseClientFactory['createAdmin']>,
    tenantId: string,
    month: string,
  ): Promise<SalaryRunFacts | null> {
    const { data, error } = await admin
      .from('payroll_runs')
      .select('summary, started_at, finished_at')
      .eq('tenant_id', tenantId)
      .eq('month', month)
      .eq('status', 'completed')
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(1)
      .maybeSingle<RunSummaryRow>();
    if (error) {
      this.logger.error('Failed to read the run for the salary export:', {
        error,
      });
      throw internalError('Failed to build the salary file');
    }
    return data === null
      ? null
      : runFactsFrom(data.summary, data.started_at, data.finished_at);
  }

  async build(user: RequestUser, month: string): Promise<SalaryExportFile> {
    const tenantId = requireTenant(user);
    if (!isMonthKey(month)) {
      throw validationError('month must be a real month written as YYYY-MM');
    }
    const admin = this.supabaseFactory.createAdmin();
    const [slips, facts] = await Promise.all([
      this.readSlips(admin, tenantId, month),
      this.readRunFacts(admin, tenantId, month),
    ]);
    if (slips.length === 0) {
      // "Run payroll first" is only true when no run happened. A month that
      // ran with nobody to pay, or left every employee out, says so — its
      // skip reasons are exactly what the owner needs next.
      const finishedEmpty = facts !== null && facts.employees === 0;
      const leftEveryoneOut =
        facts !== null && facts.payslips === 0 && (facts.employees ?? 0) > 0;
      throw new NotFoundException({
        error_code: ErrorCode.RESOURCE_NOT_FOUND,
        message: finishedEmpty
          ? `The payroll run for ${monthLabel(month)} finished with no employees to pay — no salary slips were created`
          : leftEveryoneOut
            ? `The payroll run for ${monthLabel(month)} left every employee out — open the run to see why`
            : `No salary slips exist for ${month} — run payroll for ${month} first`,
      });
    }
    return {
      file: await salaryExportXlsx(buildSalaryExport(slips, facts, month)),
      filename: `salary-${month}.xlsx`,
    };
  }
}
