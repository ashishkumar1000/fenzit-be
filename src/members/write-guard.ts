import type { SupabaseClient } from '@supabase/supabase-js';
import type { PoolClient } from 'pg';
import {
  loadApprovalTree,
  type ApprovalTree,
} from '../attendance/approval-routing';
import { ForbiddenException } from '@nestjs/common';
import { ErrorCode } from '../common/enums/error-code.enum';
import { internalError, validationError } from '../payroll/payroll.helpers';
import {
  assertInAuthoritySet,
  authoritySetFor,
  type AuthorityCaller,
} from './authority-set';

/**
 * Plan 28-20 §4, the write guard. For a tracked admin/viewer subject the
 * caller must be in the subject's authority set (first active admin above
 * them, or the owner), never the subject; an empty set is a 409. Employee
 * subjects, the owner and unknown ids pass: their rules are unchanged.
 *
 * `src` is the pg transaction the write already runs in (same-tx check), or a
 * service-role client for the PostgREST writes, where the check-then-write
 * race is accepted (plan §4). Plain table reads only, no database function.
 */
export type WriteGuardSource = PoolClient | SupabaseClient;

interface MembershipTreeRow {
  user_id: string;
  manager_id: string | null;
  role: string;
  is_owner: boolean;
  status: string;
  users: { disabled: boolean } | { disabled: boolean }[] | null;
}

async function loadTree(
  src: WriteGuardSource,
  tenantId: string,
): Promise<ApprovalTree> {
  if ('query' in src) return loadApprovalTree(src, tenantId);
  // PostgREST caps a response at 1000 rows: page until a short page, or a big
  // company's tree is cut and the chain walk misjudges the authority set.
  const PAGE = 1000;
  const rows: MembershipTreeRow[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await src
      .from('memberships')
      .select(
        'user_id, manager_id, role, is_owner, status, users!memberships_user_id_fkey(disabled)',
      )
      .eq('tenant_id', tenantId)
      .order('user_id')
      .range(from, from + PAGE - 1);
    if (error) throw internalError('Failed to check who may change this');
    const page = (data ?? []) as unknown as MembershipTreeRow[];
    rows.push(...page);
    if (page.length < PAGE) break;
  }
  const tree: ApprovalTree = new Map();
  for (const row of rows) {
    const user = Array.isArray(row.users) ? row.users[0] : row.users;
    tree.set(row.user_id, {
      userId: row.user_id,
      managerId: row.manager_id,
      role: row.role,
      isOwner: row.is_owner === true,
      status: row.status,
      disabled: user?.disabled === true,
    });
  }
  return tree;
}

/** Pay writes (structures, statutory, extras, recovery, PF, run override, employment, manager). */
export async function assertMayEditPay(
  src: WriteGuardSource,
  tenantId: string,
  caller: AuthorityCaller,
  subjectId: string,
  opts: { allowOwner?: boolean; requireActive?: boolean } = {},
): Promise<void> {
  const tree = await loadTree(src, tenantId);
  // The owner is not tracked or paid: no pay/attendance write may target them.
  // `allowOwner` is for profile data (employment fields), whose owner rules
  // 28-20 leaves unchanged: the owner's own record stays editable.
  if (tree.get(subjectId.toLowerCase())?.isOwner) {
    if (opts.allowOwner) return;
    throw new ForbiddenException({
      error_code: ErrorCode.ATTENDANCE_NOT_TRACKED,
      message: 'The owner is not tracked for attendance, leave or pay',
    });
  }
  // Pay targets are active members only (owner decision): a removed,
  // deactivated or invited subject is refused with the extras path's copy.
  // Checked after authority so an out-of-authority caller learns nothing
  // about the subject's status (403 first).
  const requireActive = () => {
    const subject = tree.get(subjectId.toLowerCase());
    if (opts.requireActive && subject && subject.status !== 'active') {
      throw validationError('This person is not an active employee.');
    }
  };
  if (!caller.platformAdmin) {
    assertInAuthoritySet(authoritySetFor(tree, subjectId), caller);
  }
  requireActive();
}

/** Attendance/leave-balance writes: same rule, named for the write-only call sites. */
export const assertSubjectWritable = assertMayEditPay;

/**
 * Plan 28-20 §6: per-member `canEditPay` for the roster the pickers read. Same
 * rule as `assertMayEditPay`, answered as a flag so the web never walks the
 * chain. The owner (not paid through payroll) and the caller themself (for an
 * admin/viewer caller, never in their own set) answer false.
 */
export async function canEditPayFlags(
  src: WriteGuardSource,
  tenantId: string,
  caller: AuthorityCaller,
  subjectIds: string[],
): Promise<Map<string, boolean>> {
  const tree = await loadTree(src, tenantId);
  const flags = new Map<string, boolean>();
  for (const id of subjectIds) {
    const subject = tree.get(id.toLowerCase());
    if (!subject || subject.isOwner) {
      flags.set(id, false);
    } else if (caller.platformAdmin) {
      flags.set(id, true);
    } else {
      const set = authoritySetFor(tree, id);
      flags.set(id, set === null || set.includes(caller.userId.toLowerCase()));
    }
  }
  return flags;
}
