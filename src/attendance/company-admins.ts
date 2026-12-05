import type { PoolClient } from 'pg';
import { resolveLeaveRoute } from './approval-routing';

/**
 * The recipients of admin-facing alerts (fake-location alerts, leave events):
 * every ACTIVE company admin of the company, read when the event happens
 * (decision 36). A removed or disabled admin stops getting alerts at once, and
 * a new admin starts. Replaces the single `tenants.owner_id` recipient.
 *
 * Plan 28-20: when `subjectId` is an admin or viewer (tracked, never the
 * owner) the recipients are that person's set member plus the owner, never the
 * subject and never every admin. An employee subject keeps every active admin.
 */
export async function readCompanyAdminIds(
  tx: PoolClient,
  tenantId: string,
  subjectId?: string,
): Promise<string[]> {
  if (subjectId) {
    const route = await resolveLeaveRoute(tx, tenantId, subjectId, subjectId);
    if (route.tracked) {
      const ids = new Set<string>();
      if (route.set.kind === 'single') ids.add(route.set.userId);
      if (route.ownerId) ids.add(route.ownerId);
      ids.delete(subjectId.toLowerCase());
      ids.delete(subjectId);
      return [...ids];
    }
  }
  const result = await tx.query<{ user_id: string }>(
    `select m.user_id
       from public.memberships m
       join public.users u on u.id = m.user_id
      where m.tenant_id = $1::uuid
        and m.role = 'company_admin'
        and m.status = 'active'
        and not u.disabled
      order by m.created_at, m.user_id`,
    [tenantId],
  );
  return result.rows.map((r) => r.user_id);
}
