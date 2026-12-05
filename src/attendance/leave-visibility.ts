import type { PoolClient } from 'pg';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import {
  hasLeaveOverride,
  isTrackedAboveEmployee,
  loadApprovalTree,
  mayDecide,
  resolveLeaveRouteWithTree,
  type ApprovalTree,
} from './approval-routing';
import { leaveNotFound } from './leave.model';

export type HiddenPairs = { employeeIds: string[]; createdBy: string[] };

/**
 * Plan 28-20: does the caller see this (employee, filer) request? The subject
 * and the filer always do, so do the resolved approvers (override holders,
 * nearest active manager, owner). Platform staff skip this check upstream.
 */
export function callerSees(
  tree: ApprovalTree,
  caller: { userId: string },
  pair: { employee_id: string; created_by: string },
): boolean {
  const me = caller.userId.toLowerCase();
  if (
    pair.employee_id.toLowerCase() === me ||
    pair.created_by.toLowerCase() === me
  ) {
    return true;
  }
  const route = resolveLeaveRouteWithTree(
    tree,
    pair.employee_id,
    pair.created_by,
  );
  return (
    hasLeaveOverride(route, caller.userId, false, false) ||
    mayDecide(route.set, caller.userId, false)
  );
}

/**
 * An admin's or viewer's request is seen by its resolved approvers only (and
 * the subject/filer), the same rule the decide gate uses. Employee subjects
 * keep today's visibility. Returns the (employee, filer) pairs this caller
 * must not see.
 */
export async function hiddenPairsFor(
  tx: PoolClient,
  tenantId: string,
  caller: RequestUser,
  loaded?: ApprovalTree,
): Promise<HiddenPairs | undefined> {
  if (caller.platformAdmin) return undefined;
  const tree = loaded ?? (await loadApprovalTree(tx, tenantId));
  const tracked = [...tree.values()]
    .filter(isTrackedAboveEmployee)
    .map((m) => m.userId);
  if (tracked.length === 0) return undefined;
  const pairs = await tx.query<{ employee_id: string; created_by: string }>(
    `select distinct employee_id, created_by from public.leave_requests
      where tenant_id = $1::uuid and employee_id = any($2::uuid[])`,
    [tenantId, tracked],
  );
  const hidden: HiddenPairs = { employeeIds: [], createdBy: [] };
  for (const p of pairs.rows) {
    if (!callerSees(tree, caller, p)) {
      hidden.employeeIds.push(p.employee_id);
      hidden.createdBy.push(p.created_by);
    }
  }
  return hidden.employeeIds.length ? hidden : undefined;
}

/** A request the caller may not see answers like a missing one (no
 *  existence leak) — same rule as the inbox list, one tree read. */
export async function assertNotHidden(
  tx: PoolClient,
  tenantId: string,
  caller: RequestUser,
  request: { employee_id: string; created_by: string },
): Promise<void> {
  if (caller.platformAdmin) return;
  const tree = await loadApprovalTree(tx, tenantId);
  const subject = tree.get(request.employee_id.toLowerCase());
  if (
    subject &&
    isTrackedAboveEmployee(subject) &&
    !callerSees(tree, caller, request)
  ) {
    throw leaveNotFound();
  }
}
