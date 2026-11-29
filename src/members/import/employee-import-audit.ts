import type { PoolClient } from 'pg';
import type { BatchCounts } from './employee-import-batch.store';

/**
 * The one `member.import` summary per batch (P9): counts only, no names or
 * values. No target user, so it cannot reuse insertAuditRows (which needs
 * targets). Same guards as write_audit_row: the actor must be enabled and
 * active in this company.
 */
export async function insertImportSummary(
  tx: PoolClient,
  a: { userId: string; tenantId: string; batchId: string; counts: BatchCounts },
): Promise<boolean> {
  return insertBatchAudit(tx, {
    userId: a.userId,
    tenantId: a.tenantId,
    action: 'member.import',
    details: { batch_id: a.batchId, ...a.counts },
  });
}

/**
 * A company audit row with no target user (same guards as insertImportSummary).
 * False when the guards wrote nothing (the actor was disabled or left meanwhile).
 */
export async function insertBatchAudit(
  tx: PoolClient,
  a: {
    userId: string;
    tenantId: string;
    action: string;
    details: Record<string, unknown>;
  },
): Promise<boolean> {
  const res = await tx.query(
    `insert into public.audit_log
       (actor_user_id, actor_is_platform_admin, tenant_id, action, target_user_id, details)
     select u.id, u.platform_admin, $2, $3, null, $4::jsonb
       from public.users u
      where u.id = $1 and not u.disabled
        and (u.platform_admin or exists (
          select 1 from public.memberships m
           where m.user_id = u.id and m.tenant_id = $2 and m.status = 'active'))`,
    [a.userId, a.tenantId, a.action, JSON.stringify(a.details)],
  );
  return res.rowCount === 1;
}
