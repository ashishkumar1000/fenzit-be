import type { PoolClient } from 'pg';
import { resolveEffective } from './effective-dating';
import { evaluateStructure, roundMoney } from './formula';
import type { StoredLine } from './salary-structures.service';

/** The effective salary structure's monthly total for a month, in integer
 *  paise: the sum of roundMoney(value) per line, which is what the run's gross
 *  is at full pay. No unpaid-leave proration (28-8 D6). `null` when no
 *  structure is effective for the month or it does not evaluate: the caller
 *  refuses, it never skips the check. */
export async function monthlyStructureTotal(
  tx: Pick<PoolClient, 'query'>,
  tenantId: string,
  membershipId: string,
  month: string,
): Promise<number | null> {
  const res = await tx.query<{ effective_from: string; lines: StoredLine[] }>(
    `select effective_from::text as effective_from, lines
       from public.salary_structures
      where tenant_id = $1::uuid and membership_id = $2::uuid`,
    [tenantId, membershipId],
  );
  const row = resolveEffective(
    res.rows.map((r) => ({ effectiveFrom: r.effective_from, lines: r.lines })),
    month,
  );
  if (!row) return null;
  const evaluation = evaluateStructure(
    row.lines.map((l) => ({
      componentId: l.componentId,
      name: l.componentId,
      amount: l.amount !== undefined ? Number(l.amount) : undefined,
      formula: l.formula,
    })),
  );
  if (!evaluation.ok) return null;
  let paise = 0;
  for (const value of evaluation.values.values()) {
    paise += Math.round(roundMoney(value) * 100);
  }
  return paise;
}
