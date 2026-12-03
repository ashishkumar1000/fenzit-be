import type { PoolClient } from 'pg';
import type { OwnerInfo } from './lock-gate';

/**
 * The company's owner (28-2: `memberships.is_owner`, at most one per
 * company), or null when it has none. Plain SQL, tenant-filtered; the lock
 * service passes its transaction, month status passes a short one.
 */
export async function readOwner(
  tx: Pick<PoolClient, 'query'>,
  tenantId: string,
): Promise<OwnerInfo | null> {
  const res = await tx.query<{
    user_id: string;
    name: string | null;
    disabled: boolean;
  }>(
    `select m.user_id::text as user_id, u.name, u.disabled
       from public.memberships m
       join public.users u on u.id = m.user_id
      where m.tenant_id = $1::uuid and m.is_owner`,
    [tenantId],
  );
  const row = res.rows[0];
  return row
    ? { userId: row.user_id, name: row.name, disabled: row.disabled }
    : null;
}
