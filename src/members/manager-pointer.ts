import type { PoolClient } from 'pg';
import { resolveDefaultManager } from '../common/members/default-manager';
import {
  probeManagerAssignment,
  readSubtreeMemberIds,
} from '../common/members/hierarchy';

/**
 * The default pointer for a member who has none (plan 28-20 §3): the company
 * default manager with the subject AND the subject's whole branch excluded
 * (admins carry pointers now), then the cycle probe. A probe failure or no
 * candidate answers null: the pointer is left unassigned, never invented.
 * Call inside the tenant lock.
 */
export async function defaultPointerFor(
  tx: PoolClient,
  tenantId: string,
  subjectId: string,
): Promise<string | null> {
  const branch = await readSubtreeMemberIds(tx, tenantId, subjectId);
  const candidate = await resolveDefaultManager(
    tx,
    tenantId,
    subjectId,
    branch,
  );
  if (!candidate) return null;
  const probe = await probeManagerAssignment(
    tx,
    tenantId,
    subjectId,
    candidate,
  );
  return probe.cycle ? null : candidate;
}

/**
 * Where a leaving manager's direct reports go (story 24-8): their own manager
 * while that person still serves, otherwise the company's default manager.
 * Never the leaver or anyone inside the leaver's branch, and probed against a
 * loop before the bulk update; a failed probe leaves the reports unassigned.
 */
export async function nextManagerForReports(
  tx: PoolClient,
  tenantId: string,
  leavingUserId: string,
  theirManagerId: string | null,
): Promise<string | null> {
  const branch = new Set(
    (await readSubtreeMemberIds(tx, tenantId, leavingUserId)).map((id) =>
      id.toLowerCase(),
    ),
  );
  let candidate: string | null = null;
  if (
    theirManagerId &&
    theirManagerId !== leavingUserId &&
    !branch.has(theirManagerId.toLowerCase())
  ) {
    const managerRes = await tx.query<{ serves: boolean }>(
      `select (m.status = 'active' and not u.disabled) as serves
         from public.memberships m
         join public.users u on u.id = m.user_id
        where m.user_id = $1 and m.tenant_id = $2`,
      [theirManagerId, tenantId],
    );
    if (managerRes.rows[0]?.serves) candidate = theirManagerId;
  }
  candidate ??= await resolveDefaultManager(tx, tenantId, leavingUserId, [
    ...branch,
  ]);
  if (!candidate) return null;
  // Everyone moving is in the leaver's branch, so one probe from the leaver
  // answers for all of them: the candidate's chain must not reach the leaver.
  const probe = await probeManagerAssignment(
    tx,
    tenantId,
    leavingUserId,
    candidate,
  );
  return probe.cycle ? null : candidate;
}
