import type { PoolClient } from 'pg';
import { MAX_HIERARCHY_DEPTH } from '../common/members/hierarchy';
import { Role } from '../common/enums/role.enum';

/** One membership as the routing walk sees it. */
export interface RoutingMember {
  userId: string;
  managerId: string | null;
  role: string;
  isOwner: boolean;
  status: string;
  disabled: boolean;
}

export type ApprovalTree = Map<string, RoutingMember>;

/**
 * Who may decide a leave request (approval-routing.md).
 *
 * - `self` — the requester is an admin: they decide it themself (D11), and a
 *   submission notifies no one.
 * - `single` — the nearest eligible manager above the requester.
 * - `fallback` — all active admins minus the actor, when the walk steps up from
 *   an unassigned member (D12).
 * - `unresolved` — ownerless company or a corrupt tree: nothing decides, and
 *   nothing is auto-approved.
 */
export type ApproverSet =
  | { kind: 'self'; userId: string }
  | { kind: 'single'; userId: string }
  | { kind: 'fallback'; userIds: string[] }
  | { kind: 'unresolved'; reason: 'ownerless' | 'corrupt' };

/** The recipients a submission notifies — `self` and `unresolved` notify no one. */
export function approverRecipients(set: ApproverSet): string[] {
  switch (set.kind) {
    case 'single':
      return [set.userId];
    case 'fallback':
      return set.userIds;
    default:
      return [];
  }
}

export function mayDecide(
  set: ApproverSet,
  callerId: string,
  callerIsAdmin: boolean,
): boolean {
  if (callerIsAdmin) return true; // the admin override (CAP-3)
  // UUID case is not significant; Postgres returns lowercase ids, so a
  // mixed-case caller id must still match the walk's answer.
  const caller = callerId.toLowerCase();
  if (set.kind === 'single') return set.userId.toLowerCase() === caller;
  if (set.kind === 'fallback') {
    return set.userIds.some((id) => id.toLowerCase() === caller);
  }
  return false;
}

/**
 * Why a row the caller can see is read-only (24-5/CAP-5). The client renders
 * the plain-English explanation from the code and never re-runs the walk.
 *
 * - `not_pending` — already decided (or not yet submittable).
 * - `higher_manager` — pending, but the caller sits above/outside the
 *   resolved approver set: they may read the row, not act on it.
 * - `unresolved` — pending, but nothing resolves (ownerless company or a
 *   corrupt tree); an admin can still override, a manager cannot.
 */
export type DecisionReason = 'not_pending' | 'higher_manager' | 'unresolved';

/** The per-row answer to "can I decide this?" — list and detail reads. */
export interface DecisionView {
  canDecide: boolean;
  /** The read-only explanation; null when `canDecide` is true. */
  reason: DecisionReason | null;
}

/**
 * The per-row decision answer, computed from the SAME walk the POST uses, so
 * a button shown here cannot disagree with the server's decision gate.
 */
export function decisionFor(
  set: ApproverSet,
  callerId: string,
  callerIsAdmin: boolean,
  pending: boolean,
): DecisionView {
  if (!pending) return { canDecide: false, reason: 'not_pending' };
  if (mayDecide(set, callerId, callerIsAdmin)) {
    return { canDecide: true, reason: null };
  }
  return {
    canDecide: false,
    reason: set.kind === 'unresolved' ? 'unresolved' : 'higher_manager',
  };
}

/** One read of the company's memberships, reusable for several walks. */
export async function loadApprovalTree(
  tx: PoolClient,
  tenantId: string,
): Promise<ApprovalTree> {
  const res = await tx.query<{
    user_id: string;
    manager_id: string | null;
    role: string;
    is_owner: boolean;
    status: string;
    disabled: boolean;
  }>(
    `select m.user_id, m.manager_id, m.role::text, m.is_owner, m.status::text, u.disabled
       from public.memberships m
       join public.users u on u.id = m.user_id
      where m.tenant_id = $1`,
    [tenantId],
  );
  const tree: ApprovalTree = new Map();
  for (const row of res.rows) {
    tree.set(row.user_id, {
      userId: row.user_id,
      managerId: row.manager_id,
      role: row.role,
      isOwner: row.is_owner === true,
      status: row.status,
      disabled: row.disabled,
    });
  }
  return tree;
}

/**
 * The membership role arrives from `role::text` as a plain string; pin the
 * enum's value as a string so the comparisons stay type-clean.
 */
export const ADMIN_ROLE: string = Role.COMPANY_ADMIN;

export function isActive(member: RoutingMember | undefined): boolean {
  return member !== undefined && member.status === 'active' && !member.disabled;
}

function activeAdmins(tree: ApprovalTree): string[] {
  return [...tree.values()]
    .filter((m) => isActive(m) && m.role === ADMIN_ROLE)
    .map((m) => m.userId)
    .sort();
}

/**
 * The resolved approver set, computed at action time (never stored on the
 * request). `actorId` is the person who filed the request — the requester for
 * a self-filing, the manager for an on-behalf filing — and is excluded so the
 * actor never decides their own filing (D14).
 */
export function resolveApproversWithTree(
  tree: ApprovalTree,
  requesterId: string,
  actorId: string,
): ApproverSet {
  // UUID case is not significant, but Map lookups are: normalise at the
  // boundary so a mixed-case client id never reads as a corrupt tree.
  const requester = tree.get(requesterId.toLowerCase());
  if (!requester) return { kind: 'unresolved', reason: 'corrupt' };
  if (isActive(requester) && requester.role === ADMIN_ROLE) {
    return { kind: 'self', userId: requester.userId };
  }
  return walkUpFrom(tree, requester, actorId.toLowerCase());
}

/**
 * The employee walk, shared by jobs and by leave for an employee subject.
 * A `company_admin` node is always the top of the chain: admins now carry a
 * manager pointer (everyone but the owner is tracked), but jobs and employee
 * leave keep treating an admin as unassigned, exactly as before.
 */
function walkUpFrom(
  tree: ApprovalTree,
  requester: RoutingMember,
  actor: string,
): ApproverSet {
  const requesterKey = requester.userId.toLowerCase();
  const fallback = (): ApproverSet => {
    const admins = activeAdmins(tree).filter((id) => id !== actor);
    return admins.length > 0
      ? { kind: 'fallback', userIds: admins }
      : { kind: 'unresolved', reason: 'ownerless' };
  };

  // Bounded walk with a visited set: a corrupt loop answers `corrupt` instead
  // of spinning (approval-routing.md rule 4).
  const visited = new Set<string>([requesterKey]);
  let current = requester.managerId;
  let steps = 0;
  while (current !== null) {
    steps += 1;
    if (steps > MAX_HIERARCHY_DEPTH + 1 || visited.has(current)) {
      return { kind: 'unresolved', reason: 'corrupt' };
    }
    visited.add(current);

    const candidate = tree.get(current);
    if (!candidate) return fallback(); // the chain leaves the company
    if (isActive(candidate) && current !== actor) {
      // The nearest eligible member decides, assigned or not: being
      // unassigned only defines what happens when the walk steps UP past them.
      return { kind: 'single', userId: current };
    }
    // Inactive, removed, disabled or the actor: climb past them. An unassigned
    // member's (or an admin's) up-step is the fallback set.
    if (candidate.managerId === null || candidate.role === ADMIN_ROLE) {
      return fallback();
    }
    current = candidate.managerId;
  }
  // The requester has no manager at all.
  return fallback();
}

/** An admin or viewer who is not the owner: tracked, and routed up their chain. */
export function isTrackedAboveEmployee(member: RoutingMember): boolean {
  return !member.isOwner && member.role !== Role.EMPLOYEE;
}

/** The active, enabled owner, or null (no owner, or the owner is disabled). */
export function activeOwnerId(tree: ApprovalTree): string | null {
  for (const m of tree.values()) {
    if (m.isOwner && isActive(m)) return m.userId;
  }
  return null;
}

/**
 * Leave routing (plan 28-20). The shared walk above stays for jobs; leave has
 * its own resolver:
 * - an employee subject walks as before (nearest manager, else every admin);
 * - an admin or viewer subject (never the owner) goes to the nearest ACTIVE
 *   manager above them that is not the actor, skipping inactive links; no one
 *   reachable means the active owner; an owner who is disabled means
 *   `unresolved` (the request waits). Nobody ever decides their own request:
 *   the walk starts above the subject and the subject is never its own owner.
 * `ownerId` is the active owner, who may also decide a tracked subject's
 * request without being in the set (set = who is asked first).
 */
export interface LeaveRoute {
  set: ApproverSet;
  /** The subject is an admin/viewer: the chain-plus-owner decision rule applies. */
  tracked: boolean;
  ownerId: string | null;
}

export function resolveLeaveRouteWithTree(
  tree: ApprovalTree,
  subjectId: string,
  actorId: string,
): LeaveRoute {
  const subject = tree.get(subjectId.toLowerCase());
  const ownerId = activeOwnerId(tree);
  if (!subject) {
    return {
      set: { kind: 'unresolved', reason: 'corrupt' },
      tracked: false,
      ownerId,
    };
  }
  const actor = actorId.toLowerCase();
  if (!isTrackedAboveEmployee(subject)) {
    return {
      set: walkUpFrom(tree, subject, actor),
      tracked: false,
      ownerId,
    };
  }

  const visited = new Set<string>([subject.userId.toLowerCase()]);
  let current = subject.managerId;
  let steps = 0;
  while (current !== null) {
    steps += 1;
    if (steps > MAX_HIERARCHY_DEPTH + 1 || visited.has(current)) {
      return {
        set: { kind: 'unresolved', reason: 'corrupt' },
        tracked: true,
        ownerId,
      };
    }
    visited.add(current);
    const candidate = tree.get(current);
    if (!candidate) break; // the chain leaves the company
    if (isActive(candidate) && current !== actor) {
      return {
        set: { kind: 'single', userId: current },
        tracked: true,
        ownerId,
      };
    }
    current = candidate.managerId;
  }
  return {
    set: ownerId
      ? { kind: 'single', userId: ownerId }
      : { kind: 'unresolved', reason: 'ownerless' },
    tracked: true,
    ownerId,
  };
}

export async function resolveLeaveRoute(
  tx: PoolClient,
  tenantId: string,
  subjectId: string,
  actorId: string,
): Promise<LeaveRoute> {
  const tree = await loadApprovalTree(tx, tenantId);
  return resolveLeaveRouteWithTree(tree, subjectId, actorId);
}

/**
 * The leave admin override. An employee's request keeps today's rule (any
 * admin). An admin's or viewer's request is decided inside the chain plus the
 * owner: only the owner (and platform support staff, who are not company
 * members) override; another admin does not.
 */
export function hasLeaveOverride(
  route: LeaveRoute,
  callerId: string,
  callerIsAdmin: boolean,
  callerIsPlatform: boolean,
): boolean {
  if (!route.tracked) return callerIsAdmin;
  if (callerIsPlatform) return true;
  return (
    route.ownerId !== null &&
    route.ownerId.toLowerCase() === callerId.toLowerCase()
  );
}

/**
 * May `callerId` file or preview leave on behalf of `subjectId`? An employee
 * subject keeps today's rules (checked by the caller). An admin/viewer subject
 * is reachable only by the nearest active manager (the set member) or the
 * owner (plus platform staff), never the subject themself. The walk starts
 * from the subject with no actor excluded, so the set member is the caller
 * when the caller is the nearest manager.
 */
export function mayFileOnBehalf(
  tree: ApprovalTree,
  subjectId: string,
  callerId: string,
  callerIsPlatform: boolean,
): boolean {
  const route = resolveLeaveRouteWithTree(tree, subjectId, subjectId);
  if (!route.tracked) return true;
  if (callerIsPlatform) return true;
  const caller = callerId.toLowerCase();
  if (caller === subjectId.toLowerCase()) return false;
  return (
    route.ownerId?.toLowerCase() === caller ||
    (route.set.kind === 'single' && route.set.userId.toLowerCase() === caller)
  );
}

export async function resolveApprovers(
  tx: PoolClient,
  tenantId: string,
  requesterId: string,
  actorId: string,
): Promise<ApproverSet> {
  const tree = await loadApprovalTree(tx, tenantId);
  return resolveApproversWithTree(tree, requesterId, actorId);
}
