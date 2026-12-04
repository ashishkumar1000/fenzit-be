import { Logger } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { internalError } from './payroll.helpers';

const logger = new Logger('StagedExtras');

/**
 * Staged extra payments in one month (28-11). The lock and the month-status
 * read share it, so their counts cannot drift. It fails closed: a malformed
 * or empty result is a 500, never "nothing staged" (the lock would proceed).
 */
export async function countStagedExtras(
  tx: Pick<PoolClient, 'query'>,
  tenantId: string,
  month: string,
  failureMessage: string,
): Promise<number> {
  try {
    const res = await tx.query<{ n: number }>(
      `select count(*)::int as n
         from public.payroll_off_cycle_lines
        where tenant_id = $1::uuid and month = $2 and status = 'staged'`,
      [tenantId, month],
    );
    if (res.rows.length !== 1) {
      throw new Error('malformed staged-extras count');
    }
    const count = res.rows[0]?.n;
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) {
      throw new Error('malformed staged-extras count');
    }
    return count;
  } catch (error: unknown) {
    logger.error('Failed to count the staged extra payments:', { error });
    throw internalError(failureMessage);
  }
}

/**
 * Staged extra payments of one month that were added AFTER its last completed
 * run (28-15). A line the last run skipped was created before that run, so it
 * is not counted here; it is `count - notInLastRun` in the month status. Fails
 * closed like the plain count.
 */
export async function countStagedExtrasNotInLastRun(
  tx: Pick<PoolClient, 'query'>,
  tenantId: string,
  month: string,
  failureMessage: string,
): Promise<number> {
  try {
    const res = await tx.query<{ n: number }>(
      `with last_run as (
         select max(finished_at) as at
           from public.payroll_runs
          where tenant_id = $1::uuid and month = $2 and status = 'completed'
       )
       select count(*)::int as n
         from public.payroll_off_cycle_lines l, last_run
        where l.tenant_id = $1::uuid and l.month = $2 and l.status = 'staged'
          and last_run.at is not null
          and l.created_at > last_run.at`,
      [tenantId, month],
    );
    if (res.rows.length !== 1) {
      throw new Error('malformed staged-extras count');
    }
    const count = res.rows[0]?.n;
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) {
      throw new Error('malformed staged-extras count');
    }
    return count;
  } catch (error: unknown) {
    logger.error(
      'Failed to count the staged extra payments added after the run:',
      { error, tenantId, month },
    );
    throw internalError(failureMessage);
  }
}
