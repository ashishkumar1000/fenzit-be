import { UnprocessableEntityException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { ErrorCode } from '../common/enums/error-code.enum';
import { formatInrPaise } from '../common/format-inr';
import { monthLabel } from '../common/month-label';
import { validationError } from './payroll.helpers';
import { monthlyStructureTotal } from './offcycle-gross';

/** The tag actually stored (28-8 D1): a recovery is always 'bonus'; an
 *  earning keeps the requested tag, defaulting to 'bonus'. */
export function storedTag(
  amount: number,
  requested: 'wage' | 'bonus' | undefined,
): 'wage' | 'bonus' {
  return amount < 0 ? 'bonus' : (requested ?? 'bonus');
}

export interface RecoveryFit {
  grossPaise: number;
  otherRecoveriesPaise: number;
  maxPaise: number;
}

/** The employee's name for the two refusal messages only (28-8 D2). */
async function displayName(
  tx: Pick<PoolClient, 'query'>,
  tenantId: string,
  membershipId: string,
): Promise<string> {
  const res = await tx.query<{ name: string | null }>(
    `select u.name
       from public.memberships m
       join public.users u on u.id = m.user_id
      where m.id = $1::uuid and m.tenant_id = $2::uuid`,
    [membershipId, tenantId],
  );
  return res.rows[0]?.name ?? 'the employee';
}

/** Sentence-start use of a name that may be the fallback ("the employee"). */
function capitalised(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/**
 * Refuses a recovery (or a set of lines containing one) that is bigger than
 * the employee's pay for the month: the effective structure's monthly total
 * plus that month's earnings. All lines count, staged and applied (28-8 D4).
 * Runs under the caller's month advisory key.
 *
 * Returns `null` when the resulting set holds no negative line — no structure
 * read happens then, so an earning never fails on a broken setup (D2/D10).
 */
export async function assertRecoveryFits(
  tx: Pick<PoolClient, 'query'>,
  tenantId: string,
  membershipId: string,
  month: string,
  opts: { excludeLineId?: string; add?: { amount: number }[] } = {},
): Promise<RecoveryFit | null> {
  const sums = await tx.query<{
    positive_paise: string;
    recovery_paise: string;
    recovery_count: number;
  }>(
    `select
       coalesce(sum(case when amount > 0 then (amount * 100)::bigint end), 0)::text as positive_paise,
       coalesce(sum(case when amount < 0 then (-amount * 100)::bigint end), 0)::text as recovery_paise,
       count(*) filter (where amount < 0)::int as recovery_count
     from public.payroll_off_cycle_lines
     where tenant_id = $1::uuid and membership_id = $2::uuid and month = $3
       and ($4::uuid is null or id <> $4::uuid)`,
    [tenantId, membershipId, month, opts.excludeLineId ?? null],
  );
  const row = sums.rows[0];
  const existingPositive = Number(row?.positive_paise ?? '0');
  const otherRecoveries = Number(row?.recovery_paise ?? '0');
  let addedPositive = 0;
  let addedRecovery = 0;
  for (const line of opts.add ?? []) {
    const paise = Math.round(line.amount * 100);
    if (paise > 0) addedPositive += paise;
    else if (paise < 0) addedRecovery += -paise;
  }

  // Only a set containing a recovery needs the structure (D2/D10).
  if (Number(row?.recovery_count ?? 0) === 0 && addedRecovery === 0) {
    return null;
  }

  const total = await monthlyStructureTotal(tx, tenantId, membershipId, month);
  if (total === null) {
    const name = await displayName(tx, tenantId, membershipId);
    throw validationError(
      `${capitalised(name)}'s salary for ${monthLabel(month)} could not be worked out. Fix their salary setup first.`,
    );
  }

  const grossPaise = total + existingPositive + addedPositive;
  const maxPaise = Math.max(0, grossPaise - otherRecoveries);
  const demanded = otherRecoveries + addedRecovery;
  if (
    ![existingPositive, otherRecoveries, grossPaise, maxPaise, demanded].every(
      Number.isSafeInteger,
    )
  ) {
    throw validationError('amount is too large');
  }
  if (demanded > grossPaise) {
    const name = await displayName(tx, tenantId, membershipId);
    throw new UnprocessableEntityException({
      error_code: ErrorCode.RECOVERY_MORE_THAN_PAY,
      message: `The most you can recover from ${name} for ${monthLabel(month)} is ₹${formatInrPaise(maxPaise)}. Add the rest to next month.`,
    });
  }
  return {
    grossPaise,
    otherRecoveriesPaise: otherRecoveries,
    maxPaise,
  };
}
