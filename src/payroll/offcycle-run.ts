import type { Logger } from '@nestjs/common';
import type { PgPoolFactory } from '../common/pg/pg-pool.factory';
import type { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { monthLabel } from '../common/month-label';
import { roundMoney } from './formula';
import { internalError } from './payroll.helpers';
import type { OffCycleLine } from './offcycle-math';

/** The run's view of the month's lines, one string per line, sorted. */
export function lineFingerprint(
  lines: Array<{
    id: string;
    membershipId: string;
    label: string;
    amount: number;
    tag: string;
    status: string;
  }>,
): string[] {
  return lines
    .map(
      (l) =>
        `${l.id}|${l.membershipId}|${l.label}|${Number(l.amount)}|${l.tag}|${l.status}`,
    )
    .sort();
}

/** The payslip's extra-payment note: `{}` when nothing was recovered or
 *  carried, otherwise both money figures (two decimals). */
export function extrasNote(input: {
  hasExtraRecovery: boolean;
  recovered: string;
  carried: string;
}): Record<string, string> {
  if (!input.hasExtraRecovery && input.carried === '0.00') return {};
  return {
    recoveredThisMonth: input.recovered,
    carriedToNextRun: input.carried,
  };
}

/** The Applied extra payments of earlier months of the same financial year,
 *  summed per membership. Read through pg so PostgREST's row cap cannot
 *  silently lower the TDS projection. */
export async function priorAppliedAnnualByMembership(
  pg: PgPoolFactory,
  tenantId: string,
  month: string,
  fyStart: string,
): Promise<Map<string, number>> {
  const totals = new Map<string, number>();
  try {
    const res = await pg.withTransaction(async (tx) =>
      tx.query<{ membership_id: string; total: string }>(
        `select membership_id::text as membership_id, sum(amount)::text as total
           from public.payroll_off_cycle_lines
          where tenant_id = $1::uuid and status = 'applied'
            and month >= $2 and month < $3
          group by membership_id`,
        [tenantId, fyStart, month],
      ),
    );
    for (const row of res.rows) {
      totals.set(row.membership_id, Number(row.total));
    }
    return totals;
  } catch {
    throw new Error('the earlier extra payments could not be loaded');
  }
}

/** One audit detail per orphaned staged line (skipped by the run). */
export function orphanAuditEntries(
  orphaned: OffCycleLine[],
  month: string,
  reasonByMembership: Map<string, string>,
): Array<Record<string, unknown>> {
  return orphaned.map((line) => ({
    id: line.id,
    membershipId: line.membershipId,
    month,
    label: line.label,
    amount: line.amount,
    reason: reasonByMembership.get(line.membershipId) ?? 'not_active_employee',
  }));
}

/** One audit detail per Employee whose run carried money. */
export function carriedAuditEntries(
  carried: Array<{ membershipId: string; amount: string }>,
): Array<Record<string, unknown>> {
  return carried.map((line) => ({
    membershipId: line.membershipId,
    amount: line.amount,
  }));
}

export function changedWhileCalculatingMessage(month: string): string {
  return `Extra payments for ${monthLabel(month)} changed while payroll was calculating. Run ${monthLabel(month)} again.`;
}

/**
 * What each Applied recovery line actually deducted on its payslip (28-12).
 * `null` for anything that is not an Applied negative line, for a legacy
 * payslip written before the id-shaped source existed, and when the payslip
 * carries no source for that line; 0 when the floor took nothing.
 */
export async function recoveredAmounts(
  admin: ReturnType<SupabaseClientFactory['createAdmin']>,
  logger: Logger,
  tenantId: string,
  rows: Array<{
    id: string;
    membershipId: string;
    month: string;
    amount: number;
    status: string;
  }>,
): Promise<Map<string, number | null>> {
  const result = new Map<string, number | null>();
  const wanted = rows.filter((r) => r.status === 'applied' && r.amount < 0);
  if (wanted.length === 0) return result;
  const months = [...new Set(wanted.map((r) => r.month))];
  const members = [...new Set(wanted.map((r) => r.membershipId))];
  const payslips: Array<{
    membership_id: string;
    salary_period: string;
    deduction_lines: Array<{ source: string; amount: string }> | null;
    extras_note: Record<string, string> | null;
  }> = [];
  // A month read is uncapped; chunk the member ids so one request never
  // builds a URL past proxy limits (the same rule as employeeNames).
  for (let i = 0; i < members.length; i += 100) {
    const { data, error } = await admin
      .from('payroll_payslips')
      .select('membership_id, salary_period, deduction_lines, extras_note')
      .eq('tenant_id', tenantId)
      .in('salary_period', months)
      .in('membership_id', members.slice(i, i + 100));
    if (error) {
      logger.error('Failed to read the payslip recovery lines:', { error });
      throw internalError('Failed to load the extra payments');
    }
    payslips.push(...((data ?? []) as unknown as typeof payslips));
  }
  for (const row of wanted) {
    const slip = payslips.find(
      (p) =>
        p.membership_id === row.membershipId && p.salary_period === row.month,
    );
    const sources = (slip?.deduction_lines ?? []).map((l) => l.source);
    const idSources = sources.filter((s) =>
      /^offcycle-recovery:[0-9a-f-]{36}:/.test(s),
    );
    if (idSources.length === 0) {
      // A payslip written before 28-12 has only label-shaped sources; the
      // figure is genuinely unknown. A payslip with an extras note but no
      // emitted line for this recovery took ₹0.00 from it.
      const note = slip?.extras_note ?? {};
      result.set(
        row.id,
        slip !== undefined && Object.keys(note).length > 0 ? 0 : null,
      );
      continue;
    }
    const prefix = `offcycle-recovery:${row.id}:`;
    const total = (slip?.deduction_lines ?? [])
      .filter((l) => l.source.startsWith(prefix))
      .reduce((sum, l) => roundMoney(sum + Number(l.amount)), 0);
    result.set(row.id, total);
  }
  return result;
}
