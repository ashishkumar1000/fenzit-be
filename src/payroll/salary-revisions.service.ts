import { Injectable, Logger } from '@nestjs/common';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import {
  internalError,
  requireTenant,
  validationError,
} from './payroll.helpers';
import { isMonthKey } from './effective-dating';
import {
  evaluateStructure,
  moneyText,
  type StructureLineInput,
} from './formula';
import { PayrollClock } from './payroll-clock.service';
import type { StoredLine } from './salary-structures.service';
import {
  SalaryRevisionReportRow,
  SalaryRevisionReportView,
} from './dto/salary-revisions.dto';

/** A structure row as this read needs it (no tenant columns: the query
 *  already filters them). */
interface StructureRow {
  membership_id: string;
  effective_from: string;
  lines: unknown;
}

interface MembershipRow {
  id: string;
  user_id: string;
  employee_code: string | null;
  users: { name: string | null } | null;
}

interface ComponentRow {
  id: string;
  name: string;
}

/**
 * The company-wide salary revision report: every dated revision that starts
 * in a chosen month, one row per employee and date, with the monthly gross
 * it brings and the gross of the revision it replaces.
 *
 * Month-start semantics are the run engine's own: a revision "starts" in the
 * month its `effective_from` falls in, and the run uses it from the first
 * month whose first day is on or after that date. So a revision dated the
 * 5th appears in the report for that month but takes effect in the next one
 * — the report is a ledger of dated revisions, not of run months. The
 * per-employee Structures tab names which revision is in force now.
 *
 * Zero database functions: two guarded reads with an explicit tenant filter,
 * then pure arithmetic over the stored lines. A structure that no longer
 * evaluates is reported with a null gross rather than a guessed number.
 */
@Injectable()
export class SalaryRevisionsService {
  private readonly logger = new Logger(SalaryRevisionsService.name);

  constructor(
    private readonly supabaseFactory: SupabaseClientFactory,
    private readonly clock: PayrollClock,
  ) {}

  async report(
    user: RequestUser,
    month?: string,
  ): Promise<SalaryRevisionReportView> {
    const tenantId = requireTenant(user);
    // A named month is validated before any read; only the default month
    // needs the company clock (its own date in its own timezone).
    let resolvedMonth = month ?? '';
    if (resolvedMonth !== '') {
      if (!isMonthKey(resolvedMonth)) {
        throw validationError('month must be YYYY-MM');
      }
    } else {
      resolvedMonth = (await this.clock.today(tenantId)).slice(0, 7);
    }
    const admin = this.supabaseFactory.createAdmin();

    const structures = await this.readStructures(admin, tenantId);
    const inMonth = structures.filter((row) =>
      row.effective_from.startsWith(`${resolvedMonth}-`),
    );
    if (inMonth.length === 0) {
      return { month: resolvedMonth, rows: [] };
    }

    const membershipIds = [...new Set(inMonth.map((row) => row.membership_id))];
    const members = await this.readMembers(admin, tenantId, membershipIds);

    const { data: componentData, error: componentError } = await admin
      .from('salary_components')
      .select('id, name')
      .eq('tenant_id', tenantId);
    if (componentError) {
      this.logger.error('Failed to read the component library:', {
        error: componentError,
      });
      throw internalError('Failed to load the salary revisions');
    }
    const nameById = new Map(
      ((componentData ?? []) as unknown as ComponentRow[]).map((row) => [
        row.id,
        row.name,
      ]),
    );

    const rows: SalaryRevisionReportRow[] = [];
    for (const row of inMonth) {
      const member = members.get(row.membership_id);
      if (member === undefined) continue;
      // The revision this one replaces: the latest earlier date for the same
      // employee. Structures are read ascending, so the list is already
      // ordered and `filter` keeps the last match last.
      const previous = structures
        .filter(
          (other) =>
            other.membership_id === row.membership_id &&
            other.effective_from < row.effective_from,
        )
        .at(-1);
      rows.push({
        userId: member.user_id,
        employeeName: member.users?.name ?? '',
        employeeCode: member.employee_code,
        effectiveFrom: row.effective_from,
        monthlyGross: this.grossOf(row.lines, nameById),
        previousFrom: previous?.effective_from ?? null,
        previousGross:
          previous === undefined
            ? null
            : this.grossOf(previous.lines, nameById),
      });
    }
    rows.sort(
      (a, b) =>
        a.employeeName.localeCompare(b.employeeName) ||
        a.effectiveFrom.localeCompare(b.effectiveFrom),
    );
    return { month: resolvedMonth, rows };
  }

  /** Every dated revision in the company, oldest first, read in pages so a
   *  long-lived tenant is never silently cut off at the API's row cap.
   *  Ordered by date then membership, so the page boundaries are stable. */
  private async readStructures(
    admin: ReturnType<SupabaseClientFactory['createAdmin']>,
    tenantId: string,
  ): Promise<StructureRow[]> {
    const pageSize = 1000;
    const rows: StructureRow[] = [];
    for (let from = 0; ; from += pageSize) {
      const { data, error } = await admin
        .from('salary_structures')
        .select('membership_id, effective_from, lines')
        .eq('tenant_id', tenantId)
        .order('effective_from', { ascending: true })
        .order('membership_id', { ascending: true })
        .range(from, from + pageSize - 1);
      if (error) {
        this.logger.error('Failed to read the salary structures:', {
          error,
        });
        throw internalError('Failed to load the salary revisions');
      }
      const page = (data ?? []) as unknown as StructureRow[];
      rows.push(...page);
      if (page.length < pageSize) break;
    }
    return rows;
  }

  /** Names and codes for the employees on the report. Read in chunks so one
   *  request never builds a URL past proxy limits on a large payroll. */
  private async readMembers(
    admin: ReturnType<SupabaseClientFactory['createAdmin']>,
    tenantId: string,
    membershipIds: string[],
  ): Promise<Map<string, MembershipRow>> {
    const members = new Map<string, MembershipRow>();
    for (let i = 0; i < membershipIds.length; i += 100) {
      const { data, error } = await admin
        .from('memberships')
        .select(
          'id, user_id, employee_code, users!memberships_user_id_fkey(name)',
        )
        .eq('tenant_id', tenantId)
        .in('id', membershipIds.slice(i, i + 100));
      if (error) {
        this.logger.error('Failed to read the members for the report:', {
          error,
        });
        throw internalError('Failed to load the salary revisions');
      }
      for (const row of (data ?? []) as unknown as MembershipRow[]) {
        members.set(row.id, row);
      }
    }
    return members;
  }

  /** The revision's monthly gross: the sum of its computed lines, or null
   *  when a line no longer resolves to a number. */
  private grossOf(
    lines: unknown,
    nameById: Map<string, string>,
  ): string | null {
    const stored = Array.isArray(lines) ? (lines as StoredLine[]) : [];
    const inputs: StructureLineInput[] = stored
      .filter((line) => typeof line?.componentId === 'string')
      .map((line) => ({
        componentId: line.componentId,
        name: nameById.get(line.componentId) ?? line.componentId,
        amount:
          typeof line.amount === 'string' ? Number(line.amount) : undefined,
        formula: line.formula,
      }));
    const evaluation = evaluateStructure(inputs);
    if (!evaluation.ok) return null;
    let total = 0;
    for (const line of stored) {
      if (typeof line?.componentId !== 'string') continue;
      // A null amount is a line the read could not resolve, not ₹0.00.
      const value =
        typeof line.amount === 'string'
          ? Number(line.amount)
          : evaluation.values.get(line.componentId);
      if (value === undefined || !Number.isFinite(value)) return null;
      total += value;
    }
    return moneyText(total);
  }
}
