import { InternalServerErrorException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { ErrorCode } from '../enums/error-code.enum';

/**
 * A direct audit insert, reproducing write_audit_row's column contract AND
 * its guards (the actor exists and is enabled and holds this company, the
 * target user exists) — the epic calls no function. One statement covers a
 * whole re-parent fan-out, so a large team cannot blow the 10 s timeout.
 */
export async function insertAuditRows(
  tx: PoolClient,
  logger: { error: (msg: string, meta?: unknown) => void },
  entry: {
    actorUserId: string;
    tenantId: string;
    action: string;
    targetUserIds: string[];
    details: Record<string, unknown>;
  },
): Promise<void> {
  if (entry.targetUserIds.length === 0) return;
  // Reproduces write_audit_row's guards: a non-blank action of at most 80
  // characters, a known un-disabled actor, live targets, and — for a company
  // action — an actor who is platform staff or active in that company. The
  // platform flag is read from the users row, never from the caller's JWT.
  const action = entry.action.trim();
  if (action.length === 0 || action.length > 80) {
    logger.error('Refusing a blank or oversized audit action', {
      action: entry.action,
    });
    throw new InternalServerErrorException({
      error_code: ErrorCode.INTERNAL_SERVER_ERROR,
      message: 'We could not save this change. Please try again.',
    });
  }
  const inserted = await tx.query(
    `insert into public.audit_log
       (actor_user_id, actor_is_platform_admin, tenant_id, action,
        target_user_id, details)
     select a.id, a.platform_admin, $2, $3, t.user_id, $5::jsonb
       from public.users a
       cross join unnest($4::uuid[]) as t(user_id)
       join public.users tu on tu.id = t.user_id
      where a.id = $1 and not a.disabled
        and (a.platform_admin or exists (
          select 1 from public.memberships m
           where m.user_id = a.id and m.tenant_id = $2
             and m.status = 'active'
        ))`,
    [
      entry.actorUserId,
      entry.tenantId,
      action,
      entry.targetUserIds,
      JSON.stringify(entry.details),
    ],
  );
  if (inserted.rowCount !== entry.targetUserIds.length) {
    logger.error('Failed to write the membership audit rows', {
      action: entry.action,
      expected: entry.targetUserIds.length,
      written: inserted.rowCount,
    });
    throw new InternalServerErrorException({
      error_code: ErrorCode.INTERNAL_SERVER_ERROR,
      message: 'We could not save this change. Please try again.',
    });
  }
}

/**
 * The company-scope twin of `insertAuditRows`: one audit row with
 * `target_user_id = null`, for a change that belongs to the company rather
 * than to a person (the employee-app company defaults, SPEC-employee-app-
 * visibility). Same guards, same single-statement shape; no stored function.
 */
export async function insertCompanyAuditRows(
  tx: PoolClient,
  logger: { error: (msg: string, meta?: unknown) => void },
  entry: {
    actorUserId: string;
    tenantId: string;
    action: string;
    details: Record<string, unknown>;
  },
): Promise<void> {
  const action = entry.action.trim();
  if (action.length === 0 || action.length > 80) {
    logger.error('Refusing a blank or oversized audit action', {
      action: entry.action,
    });
    throw new InternalServerErrorException({
      error_code: ErrorCode.INTERNAL_SERVER_ERROR,
      message: 'We could not save this change. Please try again.',
    });
  }
  const inserted = await tx.query(
    `insert into public.audit_log
       (actor_user_id, actor_is_platform_admin, tenant_id, action,
        target_user_id, details)
     select a.id, a.platform_admin, $2, $3, null, $4::jsonb
       from public.users a
      where a.id = $1 and not a.disabled
        and (a.platform_admin or exists (
          select 1 from public.memberships m
           where m.user_id = a.id and m.tenant_id = $2
             and m.status = 'active'
        ))`,
    [entry.actorUserId, entry.tenantId, action, JSON.stringify(entry.details)],
  );
  if (inserted.rowCount !== 1) {
    logger.error('Failed to write the company audit row', {
      action: entry.action,
      written: inserted.rowCount,
    });
    throw new InternalServerErrorException({
      error_code: ErrorCode.INTERNAL_SERVER_ERROR,
      message: 'We could not save this change. Please try again.',
    });
  }
}
