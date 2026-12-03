import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import type { PoolClient } from 'pg';
import { ErrorCode } from '../common/enums/error-code.enum';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { insertAuditRows } from '../common/members/audit-rows';
import { resolveDefaultManager } from '../common/members/default-manager';
import { ownerProtectedException } from '../common/members/owner-guard';
import { readSubtreeMemberIds } from '../common/members/hierarchy';
import {
  affectedApprovalRequesters,
  emitApproverSetChanges,
  emitJobApproverSetChanges,
  readPendingApprovalSnapshots,
  readPendingJobSnapshots,
  type PendingApprovalSnapshot,
  type PendingJobSnapshot,
} from '../attendance/approval-reassignment';
import { loadApprovalTree } from '../attendance/approval-routing';

/** Removal's `tx` is the caller's transaction; the caller owns the commit (plan 5 P6). */
export interface RemoveInTxInput {
  actorUserId: string;
  tenantId: string;
  memberUserId: string;
  caller: RequestUser;
  logger: { error: (msg: string, meta?: unknown) => void };
  /** Set by the import undo: the audit row records it. */
  via?: 'import_undo';
  /** Import undo only: an invited member with no live reports has no pending request to move. */
  skipApprovalDiff?: boolean;
}

/**
 * Removes one member inside the caller's transaction: the same locks, guards,
 * reparenting, audit and approval fan-out as DELETE /members/:id. The HTTP
 * route and the import undo (story 7) both call this.
 */
export async function removeInTx(
  tx: PoolClient,
  input: RemoveInTxInput,
): Promise<void> {
  const { caller, tenantId, memberUserId, logger } = input;
  await assertMayManageCompany(tx, caller, tenantId);
  await assertCompanyExists(tx, tenantId);
  await tx.query('select public.attendance_lock_tenant($1, true)', [tenantId]);
  await assertMayManageCompany(tx, caller, tenantId);

  const memberRes = await tx.query<{
    id: string;
    role: string;
    status: string;
    manager_id: string | null;
    is_owner: boolean;
  }>(
    `select id, role, status, manager_id, is_owner from public.memberships
      where user_id = $1 and tenant_id = $2 and status <> 'removed'
      for update`,
    [memberUserId, tenantId],
  );
  const member = memberRes.rows[0];
  if (!member) {
    throw new NotFoundException({
      error_code: ErrorCode.RESOURCE_NOT_FOUND,
      message: 'The person is not a member of this company',
    });
  }

  // Story 28-2: the owner is never removed.
  if (member.is_owner) throw ownerProtectedException();

  if (member.role === 'company_admin' && member.status === 'active') {
    await assertAnotherActiveAdmin(tx, tenantId, member.id);
  }

  // Capture the requesters BEFORE the write: a removal re-parents the
  // reports, so the post-write subtree no longer contains them.
  const diff = !input.skipApprovalDiff;
  const requesterIds = diff
    ? await approvalRequesters(
        tx,
        tenantId,
        memberUserId,
        member.role === 'company_admin',
      )
    : [];
  const snapshots = diff
    ? await captureApprovalSnapshots(tx, tenantId, requesterIds)
    : null;

  // Only a manager who can still serve keeps the reports; otherwise they go to
  // the company's default manager (story 24-8), never a dead pointer.
  const nextManager = await nextManagerForReports(
    tx,
    tenantId,
    memberUserId,
    member.manager_id,
  );

  const reports = await tx.query<{ user_id: string }>(
    `update public.memberships
        set manager_id = $3
      where tenant_id = $1 and manager_id = $2 and status <> 'removed'
      returning user_id`,
    [tenantId, memberUserId, nextManager],
  );

  await tx.query(
    `update public.memberships
        set status = 'removed', manager_id = null
      where id = $1`,
    [member.id],
  );

  await insertAuditRows(tx, logger, {
    actorUserId: input.actorUserId,
    tenantId,
    action: 'member.remove',
    targetUserIds: [memberUserId],
    details: {
      old_role: member.role,
      old_status: member.status,
      old_manager_id: member.manager_id,
      ...(input.via ? { via: input.via } : {}),
    },
  });

  const reportIds = reports.rows.map((row) => row.user_id);
  if (reportIds.length > 0) {
    await insertAuditRows(tx, logger, {
      actorUserId: input.actorUserId,
      tenantId,
      action: 'member.reparent',
      targetUserIds: reportIds,
      details: {
        old_manager_id: memberUserId,
        new_manager_id: nextManager,
        removed_manager_id: memberUserId,
      },
    });
  }
  if (snapshots) {
    await emitApprovalChanges(
      tx,
      tenantId,
      requesterIds,
      snapshots.approval,
      snapshots.jobs,
      input.actorUserId,
    );
  }
}

/**
 * The pending-request requesters whose walk can move when `memberUserId`'s
 * position changes: the member themself plus their subtree, captured
 * BEFORE the write (24-3/CAP-4). A removal re-parents the reports, so this
 * list is the only way the after-read can still see their requests.
 *
 * `adminAffected` widens it to every live member: an admin is the fallback
 * approver for every request whose walk ends without a manager, and those
 * requesters are not in the admin's subtree. The diff drops the ones whose
 * set did not actually move.
 */
export async function approvalRequesters(
  tx: PoolClient,
  tenantId: string,
  memberUserId: string,
  adminAffected = false,
): Promise<string[]> {
  const subtree = await readSubtreeMemberIds(tx, tenantId, memberUserId);
  const ids = affectedApprovalRequesters(memberUserId, subtree);
  if (!adminAffected) return ids;
  const active = await tx.query<{ user_id: string }>(
    `select m.user_id from public.memberships m
       join public.users u on u.id = m.user_id
      where m.tenant_id = $1 and m.status = 'active' and not u.disabled`,
    [tenantId],
  );
  return [...new Set([...ids, ...active.rows.map((row) => row.user_id)])];
}

export async function captureApprovalSnapshots(
  tx: PoolClient,
  tenantId: string,
  requesterIds: string[],
): Promise<{
  approval: Map<string, PendingApprovalSnapshot>;
  jobs: Map<string, PendingJobSnapshot>;
}> {
  const tree = await loadApprovalTree(tx, tenantId);
  const approval = await readPendingApprovalSnapshots(
    tx,
    tenantId,
    requesterIds,
    tree,
  );
  const jobs = await readPendingJobSnapshots(tx, tenantId, requesterIds, tree);
  return { approval, jobs };
}

/**
 * The set-difference notices for the SAME requesters, re-read after the
 * write — leave and jobs both, so one tree write tells every affected
 * approver about every pending request that moved.
 */
export async function emitApprovalChanges(
  tx: PoolClient,
  tenantId: string,
  requesterIds: string[],
  before: Map<string, PendingApprovalSnapshot>,
  jobBefore: Map<string, PendingJobSnapshot>,
  actorId: string,
): Promise<void> {
  const tree = await loadApprovalTree(tx, tenantId);
  const after = await readPendingApprovalSnapshots(
    tx,
    tenantId,
    requesterIds,
    tree,
  );
  const jobAfter = await readPendingJobSnapshots(
    tx,
    tenantId,
    requesterIds,
    tree,
  );
  await emitApproverSetChanges(tx, tenantId, before, after, tree);
  await emitJobApproverSetChanges(
    tx,
    tenantId,
    jobBefore,
    jobAfter,
    tree,
    actorId,
  );
}

/**
 * The caller check the former member functions ran: a live, enabled person
 * who either is fenzit staff or manages THIS company. Repeated after the
 * tenant lock, because the caller may have been demoted or removed while
 * the transaction waited.
 */
export async function assertMayManageCompany(
  tx: PoolClient,
  caller: RequestUser,
  tenantId: string,
): Promise<void> {
  const res = await tx.query<{
    platform_admin: boolean;
    disabled: boolean;
    is_company_admin: boolean;
  }>(
    `select u.platform_admin, u.disabled, exists (
       select 1 from public.memberships m
        where m.user_id = u.id and m.tenant_id = $2
          and m.status = 'active' and m.role = 'company_admin'
     ) as is_company_admin
       from public.users u
      where u.id = $1`,
    [caller.userId, tenantId],
  );
  const row = res.rows[0];
  if (!row || row.disabled || (!row.platform_admin && !row.is_company_admin)) {
    throw new ForbiddenException({
      error_code: ErrorCode.FORBIDDEN,
      message: 'You do not have permission to do that',
    });
  }
}

export async function assertCompanyExists(
  tx: PoolClient,
  tenantId: string,
): Promise<void> {
  const tenant = await tx.query('select 1 from public.tenants where id = $1', [
    tenantId,
  ]);
  if (tenant.rowCount === 0) {
    throw new NotFoundException({
      error_code: ErrorCode.RESOURCE_NOT_FOUND,
      message: 'Not found',
    });
  }
}

export async function assertAnotherActiveAdmin(
  tx: PoolClient,
  tenantId: string,
  memberRowId: string,
): Promise<void> {
  const others = await tx.query<{ n: number }>(
    `select count(*)::int as n from public.memberships m
       join public.users u on u.id = m.user_id
      where m.tenant_id = $1 and m.role = 'company_admin'
        and m.status = 'active' and m.id <> $2 and not u.disabled`,
    [tenantId, memberRowId],
  );
  if ((others.rows[0]?.n ?? 0) === 0) {
    throw new ConflictException({
      error_code: ErrorCode.LAST_ADMIN,
      message: 'The company must keep at least one active admin',
    });
  }
}

/**
 * Where a leaving manager's direct reports go (story 24-8): their own manager
 * while that person still serves, otherwise the company's default manager.
 */
async function nextManagerForReports(
  tx: PoolClient,
  tenantId: string,
  leavingUserId: string,
  theirManagerId: string | null,
): Promise<string | null> {
  if (theirManagerId && theirManagerId !== leavingUserId) {
    const managerRes = await tx.query<{ serves: boolean }>(
      `select (m.status = 'active' and not u.disabled) as serves
         from public.memberships m
         join public.users u on u.id = m.user_id
        where m.user_id = $1 and m.tenant_id = $2`,
      [theirManagerId, tenantId],
    );
    if (managerRes.rows[0]?.serves) return theirManagerId;
  }
  return resolveDefaultManager(tx, tenantId, leavingUserId);
}
