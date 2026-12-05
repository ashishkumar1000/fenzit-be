import { ConflictException, ForbiddenException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { MAX_HIERARCHY_DEPTH } from '../common/members/hierarchy';
import { ErrorCode } from '../common/enums/error-code.enum';
import {
  ADMIN_ROLE,
  activeOwnerId,
  isActive,
  isTrackedAboveEmployee,
  loadApprovalTree,
  type ApprovalTree,
} from '../attendance/approval-routing';

/**
 * Plan 28-20, decisions C-G: who may change an admin's or viewer's pay,
 * attendance, pointer, employment, role or access.
 *
 * The authority set of a tracked admin/viewer subject = the first ACTIVE admin
 * above them in the manager chain (plain employee/viewer managers are skipped)
 * plus the active owner. Never the subject. A removed subject answers to the
 * owner only. Employee subjects, the owner and unknown ids answer `null`: this
 * guard does not restrict them (their rules are unchanged).
 *
 * Pure over the loaded tree, so the §4 write guard (`assertMayEditPay`) and the
 * member-change gate below share one definition.
 */
export function authoritySetFor(
  tree: ApprovalTree,
  subjectId: string,
): string[] | null {
  const subject = tree.get(subjectId.toLowerCase());
  if (!subject || !isTrackedAboveEmployee(subject)) return null;
  const set = new Set<string>();
  const ownerId = activeOwnerId(tree);
  if (ownerId) set.add(ownerId.toLowerCase());
  if (subject.status !== 'removed') {
    const visited = new Set<string>([subject.userId.toLowerCase()]);
    let current = subject.managerId;
    let steps = 0;
    while (current !== null && steps <= MAX_HIERARCHY_DEPTH + 1) {
      steps += 1;
      const key = current.toLowerCase();
      if (visited.has(key)) break;
      visited.add(key);
      const node = tree.get(key);
      if (!node) break;
      if (isActive(node) && node.role === ADMIN_ROLE) {
        set.add(key);
        break;
      }
      current = node.managerId;
    }
  }
  return [...set].sort();
}

export interface AuthorityCaller {
  userId: string;
  platformAdmin?: boolean;
}

/** Throws unless the caller may act on a subject whose set is `set`. */
export function assertInAuthoritySet(
  set: string[] | null,
  caller: AuthorityCaller,
): void {
  if (set === null || caller.platformAdmin) return;
  if (set.length === 0) {
    throw new ConflictException({
      error_code: ErrorCode.MEMBERSHIP_STATE,
      message: 'No one can edit this right now',
    });
  }
  if (!set.includes(caller.userId.toLowerCase())) {
    throw new ForbiddenException({
      error_code: ErrorCode.FORBIDDEN,
      message: 'Only the first admin above them or the owner can change this',
    });
  }
}

/** Subject gate: the caller must be in the subject's authority set. */
export async function assertCallerInAuthoritySet(
  tx: PoolClient,
  tenantId: string,
  caller: AuthorityCaller,
  subjectId: string,
): Promise<void> {
  const tree = await loadApprovalTree(tx, tenantId);
  assertInAuthoritySet(authoritySetFor(tree, subjectId), caller);
}

function cloneTree(tree: ApprovalTree): ApprovalTree {
  return new Map([...tree].map(([id, m]) => [id, { ...m }]));
}

/**
 * Decision G. A change to one member (pointer, role, active/removal) is gated
 * twice: the caller must be in the SUBJECT's authority set, and, for every
 * OTHER admin/viewer whose authority set the change would alter, in that
 * person's CURRENT set. `mutate` edits a copy of the tree into the state the
 * write is about to create. This closes demote->edit->promote and
 * re-parenting yourself above someone.
 *
 * Decision I: for those OTHER members, a caller who is already an ancestor in
 * their current chain (at or above it) may act; callers outside the chain stay
 * refused. The owner always passes via the authority sets.
 */
export async function assertMayChangeMember(
  tx: PoolClient,
  tenantId: string,
  caller: AuthorityCaller,
  subjectId: string,
  mutate?: (tree: ApprovalTree) => void,
): Promise<void> {
  if (caller.platformAdmin) return;
  const before = await loadApprovalTree(tx, tenantId);
  assertInAuthoritySet(authoritySetFor(before, subjectId), caller);
  if (!mutate) return;
  const after = cloneTree(before);
  mutate(after);
  const subject = subjectId.toLowerCase();
  for (const [id, member] of before) {
    if (id === subject || member.status === 'removed') continue;
    const was = authoritySetFor(before, id);
    if (was === null) continue;
    const now = authoritySetFor(after, id);
    if (now !== null && now.join() === was.join()) continue;
    if (isAncestorOf(before, caller.userId, id)) continue;
    assertInAuthoritySet(was, caller);
  }
}

/** True when `callerId` sits anywhere above `memberId` in the current manager chain. */
function isAncestorOf(
  tree: ApprovalTree,
  callerId: string,
  memberId: string,
): boolean {
  const target = callerId.toLowerCase();
  const visited = new Set<string>([memberId]);
  let current = tree.get(memberId)?.managerId ?? null;
  while (current !== null && visited.size <= MAX_HIERARCHY_DEPTH + 2) {
    const key = current.toLowerCase();
    if (key === target) return true;
    if (visited.has(key)) return false;
    visited.add(key);
    current = tree.get(key)?.managerId ?? null;
  }
  return false;
}
