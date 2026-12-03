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
