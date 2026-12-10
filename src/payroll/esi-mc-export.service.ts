import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { ErrorCode } from '../common/enums/error-code.enum';
import { isMonthKey } from './effective-dating';
import { buildMcRows, mcToXls, type McSlip } from './esi-mc-export';
import {
  internalError,
  requireTenant,
  validationError,
} from './payroll.helpers';

export interface EsiMcFile {
  file: Buffer;
  filename: string;
  rows: number;
  warnings: string[];
}

/** Rows per payslip page, and ids per lookup (keeps the URL short). */
const PAGE = 1000;
const ID_CHUNK = 100;

interface SlipRow {
  membership_id: string;
  employee_name: string | null;
  paid_days: string | number;
  esi_wages: string | number;
}

/**
 * GET /payroll/esi/mc-export — the month's ESIC monthly-contribution upload
 * sheet, built from the payslip snapshots (never recomputed), so it always
 * matches what the employees were deducted. Read-only; plain table reads.
 */
@Injectable()
export class PayrollEsiMcExportService {
  private readonly logger = new Logger(PayrollEsiMcExportService.name);

  constructor(private readonly supabaseFactory: SupabaseClientFactory) {}

  /** Every slip of the month, paged — PostgREST caps one read at 1000 rows. */
  private async readSlips(
    admin: ReturnType<SupabaseClientFactory['createAdmin']>,
    tenantId: string,
    month: string,
  ): Promise<SlipRow[]> {
    const out: SlipRow[] = [];
    for (let from = 0; ;) {
      const { data, error } = await admin
        .from('payroll_payslips')
        .select('membership_id, employee_name, paid_days, esi_wages')
        .eq('tenant_id', tenantId)
        .eq('salary_period', month)
        // slip_number has no unique index, so it needs a tie-break to keep
        // paging stable.
        .order('slip_number', { ascending: true })
        .order('id', { ascending: true })
        .range(from, from + PAGE - 1);
      if (error) {
        this.logger.error('Failed to read payslips for the ESIC export:', {
          error,
        });
        throw internalError('Failed to build the ESIC file');
      }
      const page = (data ?? []) as unknown as SlipRow[];
      out.push(...page);
      // Advance by what came back, never by PAGE. Stepping by PAGE under a
      // server cap below PAGE would skip the rows in the gap, and the file
      // must hold the whole month.
      from += page.length;
      // A short page is the last page: the salary export's count check is what
      // catches a server cap, so this needs no extra empty round trip.
      if (page.length < PAGE) return out;
    }
  }

  async build(user: RequestUser, month: string): Promise<EsiMcFile> {
    const tenantId = requireTenant(user);
    if (!isMonthKey(month)) {
      throw validationError('month must be a real month written as YYYY-MM');
    }
    const admin = this.supabaseFactory.createAdmin();
    const slips = await this.readSlips(admin, tenantId, month);
    if (slips.length === 0) {
      throw new NotFoundException({
        error_code: ErrorCode.RESOURCE_NOT_FOUND,
        message: `No payslips exist for ${month} — run payroll for ${month} first`,
      });
    }
    const ids = slips.map((s) => s.membership_id);
    const ipOf = new Map<string, string | null>();
    const excluded = new Set<string>();
    for (let i = 0; i < ids.length; i += ID_CHUNK) {
      const chunk = ids.slice(i, i + ID_CHUNK);
      const [members, exclusions] = await Promise.all([
        admin
          .from('memberships')
          .select('id, esi_number')
          .eq('tenant_id', tenantId)
          .in('id', chunk),
        admin
          .from('payroll_esi_exclusions')
          .select('membership_id')
          .eq('tenant_id', tenantId)
          .eq('excluded', true)
          .in('membership_id', chunk),
      ]);
      if (members.error || exclusions.error) {
        this.logger.error('Failed to read ESI facts for the ESIC export:', {
          error: members.error ?? exclusions.error,
        });
        throw internalError('Failed to build the ESIC file');
      }
      for (const m of (members.data ?? []) as Array<{
        id: string;
        esi_number: string | null;
      }>) {
        ipOf.set(m.id, m.esi_number);
      }
      for (const e of (exclusions.data ?? []) as Array<{
        membership_id: string;
      }>) {
        excluded.add(e.membership_id);
      }
    }
    const input: McSlip[] = slips.map((s) => ({
      membershipId: s.membership_id,
      employeeName: s.employee_name,
      ipNumber: ipOf.get(s.membership_id) ?? null,
      paidDays: Number(s.paid_days),
      esiWages: Number(s.esi_wages),
      excluded: excluded.has(s.membership_id),
    }));
    const { rows, warnings } = buildMcRows(input);
    if (rows.length === 0) {
      throw validationError(
        `No one is insured under ESI in ${month}, so there is nothing to upload${
          warnings.length ? `. ${warnings.join(' ')}` : ''
        }`,
      );
    }
    return {
      file: mcToXls(rows),
      filename: `esic-mc-${month}.xls`,
      rows: rows.length,
      warnings,
    };
  }
}
