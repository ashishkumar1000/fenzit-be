import type { PoolClient } from 'pg';
import type { LockGateInput } from './lock-gate';
import { readOwner } from './payroll-owner';
import { countStagedExtras } from './staged-extras';
import { DEFAULT_DIVISOR } from './payroll-settings.service';
import { salaryMonthOf } from './salary-month';
import {
  DIVISOR_CONVENTIONS,
  DivisorConvention,
} from './dto/payroll-settings.dto';

export const asDivisor = (value: unknown): DivisorConvention | null =>
  DIVISOR_CONVENTIONS.includes(value as DivisorConvention)
    ? (value as DivisorConvention)
    : null;

export interface GateFacts {
  input: LockGateInput;
  /** The month's latest completed run (finished_at desc), or null. */
  latestRunId: string | null;
}

/**
 * The facts the lock gate reads, taken inside the caller's transaction (the
 * month's advisory key held): the lock and the approve share this one read so
 * "the latest completed run" and every other fact are the same row for both
 * (28-19 H2).
 */
export async function readGateFacts(
  tx: Pick<PoolClient, 'query'>,
  args: {
    tenantId: string;
    month: string;
    today: string;
    callerId: string;
    failure: string;
  },
): Promise<GateFacts> {
  const { tenantId, month, today, callerId } = args;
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
  const runs = await tx.query<{
    id: string;
    status: string;
    divisor: string | null;
    approved_at: string | null;
  }>(
    `select id, status, summary->>'divisor' as divisor, approved_at
       from public.payroll_runs
      where tenant_id = $1::uuid and month = $2
      order by finished_at desc nulls last`,
    [tenantId, month],
  );
  const stagedExtras = await countStagedExtras(
    tx,
    tenantId,
    month,
    args.failure,
  );
  const lockedMonths = new Set(locks.rows.map((r) => r.month));
  const firstSalaryMonth = settings.rows[0]?.first_salary_month ?? null;
  const latest = runs.rows.find((r) => r.status === 'completed');
  return {
    latestRunId: latest?.id ?? null,
    input: {
      month,
      today,
      firstSalaryMonth,
      salaryMonth: salaryMonthOf(firstSalaryMonth, lockedMonths, today),
      callerId,
      owner,
      locked: lockedMonths.has(month),
      runInFlight: runs.rows.some(
        (r) => r.status === 'queued' || r.status === 'running',
      ),
      hasCompletedRun: latest !== undefined,
      lastRunDivisor: asDivisor(latest?.divisor),
      divisor:
        asDivisor(settings.rows[0]?.divisor_convention) ?? DEFAULT_DIVISOR,
      stagedExtras,
      latestRunApproved: latest?.approved_at != null,
    },
  };
}
