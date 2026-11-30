import { ConflictException, NotFoundException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { ErrorCode } from '../../common/enums/error-code.enum';

/** Who blocks an undo, by display name only (no phone, no ids). */
export interface UndoBlocker {
  name: string;
  reason:
    | 'logged_in'
    | 'job'
    | 'attendance'
    | 'payslip'
    | 'salary'
    | 'leave'
    | 'changed';
}

export interface UndoTarget {
  userId: string;
  name: string;
  /** Re-activated by this batch: only records from the batch on can block it (Q-9). */
  wasReactivated: boolean;
  /** Has live reports: their pending requests may move, so the approval diff runs (P4). */
  hasReports: boolean;
}

export interface UndoPlan {
  batchId: string;
  /** Members still to remove (created by this batch, not yet removed). */
  toRemove: UndoTarget[];
}

/**
 * Locks the batch and every membership it created (plan 7 P1), then checks the
 * blockers. Returns the plan, or throws 409 naming the blockers (nothing changed).
 * Caller owns the transaction; must run under the tenant lock.
 */
export async function planUndo(
  tx: PoolClient,
  tenantId: string,
  batchId: string,
): Promise<UndoPlan> {
  const batch = await tx.query<{
    id: string;
    status: string;
    created_at: Date;
  }>(
    `select id::text as id, status, created_at from public.employee_import_batches
      where id = $1 and tenant_id = $2 for update`,
    [batchId, tenantId],
  );
  const b = batch.rows[0];
  if (!b) {
    throw new NotFoundException({
      error_code: ErrorCode.RESOURCE_NOT_FOUND,
      message: 'Not found',
    });
  }
  if (b.status === 'undone') {
    throw new ConflictException({
      error_code: ErrorCode.IMPORT_ALREADY_UNDONE,
      message: 'This import has already been reversed.',
    });
  }
  if (b.status === 'running') {
    throw new ConflictException({
      error_code: ErrorCode.IMPORT_ALREADY_RUNNING,
      message:
        'Employees are still being added. Please wait until the process finishes before reversing it.',
    });
  }

  // Every membership this batch created. Lock them in one statement (P1).
  const created = await tx.query<{
    user_id: string;
    name: string;
    status: string;
    was_reactivated: boolean;
    other_batch: boolean;
  }>(
    `select r.membership_user_id::text as user_id,
            coalesce(nullif(btrim(u.name), ''), nullif(btrim(r.employee_name), ''), 'Row ' || r.row_number) as name,
            m.status, r.was_reactivated,
            exists (
              select 1 from public.employee_import_rows r2
                join public.employee_import_batches b2 on b2.id = r2.batch_id
               where r2.membership_user_id = r.membership_user_id
                 and r2.tenant_id = r.tenant_id
                 and r2.status = 'created'
                 and r2.batch_id <> r.batch_id
                 and b2.created_at > b.created_at
            ) as other_batch
       from public.employee_import_rows r
       join public.employee_import_batches b on b.id = r.batch_id
       join public.memberships m
         on m.user_id = r.membership_user_id and m.tenant_id = r.tenant_id
       left join public.users u on u.id = m.user_id
      where r.batch_id = $1 and r.tenant_id = $2 and r.status = 'created'
      order by r.row_number
        for update of m`,
    [batchId, tenantId],
  );

  const blockers: UndoBlocker[] = [];
  const toRemove: UndoTarget[] = [];
  for (const row of created.rows) {
    // A later batch re-created this person: their removal belongs to that batch (P5).
    if (row.other_batch) continue;
    if (row.status === 'removed') continue;
    // Only an untouched invite can be undone: a login or a deactivation blocks (P1).
    if (row.status !== 'invited') {
      blockers.push({
        name: row.name,
        reason: row.status === 'active' ? 'logged_in' : 'changed',
      });
      continue;
    }
    toRemove.push({
      userId: row.user_id,
      name: row.name,
      wasReactivated: row.was_reactivated,
      hasReports: false,
    });
  }

  if (toRemove.length > 0) {
    const withReports = await tx.query<{ manager_id: string }>(
      `select distinct manager_id::text as manager_id from public.memberships
        where tenant_id = $1 and manager_id = any($2::uuid[]) and status <> 'removed'`,
      [tenantId, toRemove.map((t) => t.userId)],
    );
    const managers = new Set(withReports.rows.map((r) => r.manager_id));
    for (const t of toRemove) t.hasReports = managers.has(t.userId);
  }

  // Use checks (P2, Q-9). A person this batch newly created had no records
  // before it, so any record blocks (a job made earlier may be assigned later).
  // Only a re-activated person's older records are history and do not block.
  if (toRemove.length > 0) {
    const ids = toRemove.map((t) => t.userId);
    const since = toRemove.map((t) => (t.wasReactivated ? b.created_at : null));
    const uses = await tx.query<{
      user_id: string;
      reason: UndoBlocker['reason'];
    }>(
      `with t as (
         select * from unnest($2::uuid[], $3::timestamptz[]) as t(user_id, since)
       )
       select x.user_id::text as user_id, x.reason from (
         select technician_id as user_id, 'job' as reason, created_at from public.jobs
          where tenant_id = $1 and technician_id = any($2::uuid[])
         union all
         select employee_id, 'attendance', created_at from public.attendance_records
          where tenant_id = $1 and employee_id = any($2::uuid[])
         union all
         select user_id, 'payslip', created_at from public.payroll_payslips
          where tenant_id = $1 and user_id = any($2::uuid[])
         union all
         select m.user_id, 'salary', s.created_at from public.salary_structures s
           join public.memberships m on m.id = s.membership_id
          where s.tenant_id = $1 and m.user_id = any($2::uuid[])
         union all
         select employee_id, 'leave', created_at from public.leave_requests
          where tenant_id = $1 and employee_id = any($2::uuid[])
       ) x
       join t on t.user_id = x.user_id
      where t.since is null or x.created_at >= t.since`,
      [tenantId, ids, since],
    );
    const names = new Map(toRemove.map((t) => [t.userId, t.name]));
    const seen = new Set<string>();
    for (const u of uses.rows) {
      if (seen.has(u.user_id + u.reason)) continue;
      seen.add(u.user_id + u.reason);
      blockers.push({
        name: names.get(u.user_id) ?? 'Unknown',
        reason: u.reason,
      });
    }
  }

  if (blockers.length > 0) {
    throw new ConflictException({
      error_code: ErrorCode.IMPORT_UNDO_BLOCKED,
      message:
        'This import cannot be reversed because some employees have already started using Fenzit. No changes were made.',
      blockers: blockers.map((x) => ({ name: x.name, reason: x.reason })),
    });
  }
  return { batchId, toRemove };
}

/** Marks the batch undone and writes the one `member.import_undo` summary (P6, P11). */
export async function markBatchUndone(
  tx: PoolClient,
  batchId: string,
  undoneBy: string,
): Promise<void> {
  await tx.query(
    `update public.employee_import_batches
        set status = 'undone', undone_at = now(), undone_by = $2
      where id = $1`,
    [batchId, undoneBy],
  );
}
