import { ConflictException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import type { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { ErrorCode } from '../common/enums/error-code.enum';
import { dayLabel, monthLabel } from '../common/month-label';
import { monthEnd, nextMonth } from './run-window';
import { internalError } from './payroll.helpers';

export const MIN_REPEAT_MONTHS = 2;
export const MAX_REPEAT_MONTHS = 12;

/** `count` consecutive months starting at `first` (YYYY-MM). */
export function repeatMonths(first: string, count: number): string[] {
  const months: string[] = [];
  let month = first;
  for (let i = 0; i < count; i += 1) {
    months.push(month);
    month = nextMonth(month);
  }
  return months;
}

/** The exit date when a STAGED line's month starts after it (the run skips
 *  that line as an orphan), else null. `exitDate` is YYYY-MM-DD or null. */
export function employeeLeftOn(
  exitDate: string | null,
  month: string,
  status: string,
): string | null {
  if (status !== 'staged' || exitDate === null) return null;
  return `${month}-01` > exitDate ? exitDate : null;
}

/** The membership facts the salary run checks before paying a line. */
export interface RunFacts {
  name: string | null;
  role: string;
  status: string;
  exitDate: string | null;
  joinDate: string | null;
}

/** Why the salary run will skip a STAGED line, in the run's own order
 *  (inactive, missing joining date, then the employment window), else null.
 *  Null too when the facts are unknown (the names read failed): never a
 *  guessed reason. Covers the membership-level skips only; structure and
 *  attendance enrolment skips are named by the run summary after a run.
 *  The DB checks (an exit needs a join, exit >= join) mean the two window
 *  tests below cover every empty window. */
export function runSkipReason(
  facts: RunFacts | null,
  month: string,
  status: string,
): string | null {
  if (status !== 'staged' || facts === null) return null;
  const who = facts.name?.trim() || 'This employee';
  if (facts.role !== 'employee' || facts.status !== 'active') {
    return `${who} is no longer an active employee.`;
  }
  if (facts.joinDate === null) {
    return `${who} has no joining date. Add it on their profile.`;
  }
  if (facts.exitDate !== null && facts.exitDate < `${month}-01`) {
    return `${who} left on ${dayLabel(facts.exitDate)}.`;
  }
  if (facts.joinDate > monthEnd(month)) {
    return `${who}'s joining date is ${dayLabel(facts.joinDate)}, after ${monthLabel(month)}.`;
  }
  return null;
}

export interface RepeatSummary {
  lastMonth: string;
  stagedLeft: number;
  nextStagedMonth: string | null;
}

/** The summary computed from rows already in hand (the batch create). */
export function summaryOf(
  rows: { month: string; status: string }[],
): RepeatSummary {
  const months = rows.map((r) => r.month).sort();
  const staged = rows
    .filter((r) => r.status === 'staged')
    .map((r) => r.month)
    .sort();
  return {
    lastMonth: months[months.length - 1],
    stagedLeft: staged.length,
    nextStagedMonth: staged[0] ?? null,
  };
}

/** One grouped read: group id -> summary. Tenant-scoped, SQL aggregates (no
 *  row cap). Empty input returns an empty map without a query. */
export async function repeatSummaries(
  pg: PgPoolFactory,
  tenantId: string,
  groupIds: string[],
): Promise<Map<string, RepeatSummary>> {
  const summaries = new Map<string, RepeatSummary>();
  if (groupIds.length === 0) return summaries;
  try {
    return await pg.withTransaction(async (tx) => {
      const res = await tx.query<{
        group_id: string;
        last_month: string;
        staged_left: number;
        next_staged_month: string | null;
      }>(
        `select repeat_group_id::text as group_id,
                max(month)::text as last_month,
                (count(*) filter (where status = 'staged'))::int as staged_left,
                (min(month) filter (where status = 'staged'))::text as next_staged_month
           from public.payroll_off_cycle_lines
          where tenant_id = $1::uuid and repeat_group_id = any($2::uuid[])
          group by repeat_group_id`,
        [tenantId, groupIds],
      );
      for (const row of res.rows) {
        summaries.set(row.group_id, {
          lastMonth: row.last_month,
          stagedLeft: Number(row.staged_left),
          nextStagedMonth: row.next_staged_month,
        });
      }
      return summaries;
    });
  } catch {
    throw internalError('Failed to load the repeating extra payments');
  }
}

/** One query: refuse 409 PAYROLL_RUN_IN_PROGRESS if any of the months has a
 *  queued or running run (the 28-7 sentence, naming the first). */
export async function assertNoRunInProgressIn(
  tx: Pick<PoolClient, 'query'>,
  tenantId: string,
  months: string[],
): Promise<void> {
  const res = await tx.query<{ month: string }>(
    `select month from public.payroll_runs
      where tenant_id = $1::uuid and month = any($2::text[])
        and status in ('queued', 'running')
      order by month limit 1`,
    [tenantId, months],
  );
  const first = res.rows[0]?.month;
  if (first !== undefined) {
    throw new ConflictException({
      error_code: ErrorCode.PAYROLL_RUN_IN_PROGRESS,
      message: `Payroll is running for ${monthLabel(first)}. Try again once it finishes.`,
    });
  }
}
