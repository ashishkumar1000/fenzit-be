import type { PoolClient } from 'pg';

/**
 * The company's default reporting manager (story 24-8): every non-admin
 * member always has one, so "no manager" is not a state the product can show.
 *
 * The company owner (story 28-2, `memberships.is_owner`) is the default. The
 * owner can never be removed, deactivated or demoted, but Fenzit staff can
 * disable their account, so the answer falls back to the earliest active
 * admin. Null means the company has no active admin at all, which the
 * last-admin rule makes unreachable — callers treat it as "leave unassigned"
 * rather than inventing one.
 *
 * `excludeUserId` keeps the person who is leaving (being deactivated or
 * removed) out of the answer, so a re-parent never points their reports back
 * at them. `excludeUserIds` also keeps the leaver's whole branch out (admins now
 * carry pointers, so a default inside the branch would close a loop).
 */
export async function resolveDefaultManager(
  tx: PoolClient,
  tenantId: string,
  excludeUserId: string | null = null,
  excludeUserIds: string[] = [],
): Promise<string | null> {
  const { rows } = await tx.query<{ user_id: string }>(
    `select m.user_id
       from public.memberships m
       join public.users u on u.id = m.user_id
      where m.tenant_id = $1
        and m.role = 'company_admin'
        and m.status = 'active'
        and not u.disabled
        and ($2::uuid is null or m.user_id <> $2)${
          excludeUserIds.length > 0
            ? '\n        and m.user_id <> all($3::uuid[])'
            : ''
        }
      order by m.is_owner desc, m.created_at, m.user_id
      limit 1`,
    excludeUserIds.length > 0
      ? [tenantId, excludeUserId, excludeUserIds]
      : [tenantId, excludeUserId],
  );
  return rows[0]?.user_id ?? null;
}
