import type { Logger } from '@nestjs/common';
import { UnprocessableEntityException } from '@nestjs/common';
import { ErrorCode } from '../common/enums/error-code.enum';
import { monthLabel } from '../common/month-label';
import type { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import type { OffCycleLineView } from './dto/payroll-offcycle.dto';
import {
  employeeLeftOn,
  runSkipReason,
  type RepeatSummary,
} from './offcycle-repeat';

/** One row of payroll_off_cycle_lines as the API reads it. */
export interface LineRow {
  id: string;
  membership_id: string;
  month: string;
  label: string;
  amount: string;
  tag: string;
  status: string;
  acknowledged: boolean;
  repeat_group_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface EmployeeRef {
  userId: string;
  name: string | null;
  exitDate: string | null;
  /** The facts `runSkipReason` reads — required so every caller passes them. */
  isOwner: boolean;
  status: string;
  joinDate: string | null;
}

/** The one column list for add, list and update (select and RETURNING). */
export const LINE_COLUMNS =
  'id, membership_id, month, label, amount, tag, status, acknowledged, repeat_group_id, created_at, updated_at';

export function isUniqueViolation(e: unknown): boolean {
  return (
    typeof e === 'object' &&
    e !== null &&
    (e as { code?: string }).code === '23505'
  );
}

/** A cancel refused only because it would strand recoveries (28-9 D5) gets
 *  the removal sentence, not the add one. Any other error is rethrown. */
export function rethrowRemovalRefusal(
  error: unknown,
  name: string,
  month: string,
): never {
  const body = (error as { getResponse?: () => unknown }).getResponse?.() ?? {};
  if (
    typeof body === 'object' &&
    body !== null &&
    (body as { error_code?: string }).error_code ===
      ErrorCode.RECOVERY_MORE_THAN_PAY
  ) {
    throw new UnprocessableEntityException({
      error_code: ErrorCode.RECOVERY_MORE_THAN_PAY,
      message: `Cancelling this would leave ${name}'s recoveries bigger than their pay for ${monthLabel(month)}. Cancel or reduce a recovery first.`,
    });
  }
  throw error;
}

export function toView(
  row: LineRow,
  employee: EmployeeRef | null,
  summaries: Map<string, RepeatSummary>,
): OffCycleLineView {
  const groupId = row.repeat_group_id;
  // A group cancelled between the rows read and the summary read leaves no
  // summary row. A stale null beats failing the whole list with a 500.
  const summary = groupId === null ? null : (summaries.get(groupId) ?? null);
  return {
    id: row.id,
    membershipId: row.membership_id,
    employeeName: employee?.name ?? null,
    employeeUserId: employee?.userId ?? null,
    month: row.month,
    label: row.label,
    amount: Number(row.amount),
    tag: row.tag as 'wage' | 'bonus',
    status: row.status as 'staged' | 'applied',
    acknowledged: row.acknowledged,
    repeatGroupId: groupId,
    repeatSummary: summary ?? null,
    employeeLeftOn: employeeLeftOn(
      employee?.exitDate ?? null,
      row.month,
      row.status,
    ),
    runSkipReason: runSkipReason(employee, row.month, row.status),
    recoveredAmount: null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Names, user ids and the run facts (owner flag, status, join and exit dates)
 *  for the lines' employees, in one tenant-scoped read. */
export async function employeeNames(
  admin: ReturnType<SupabaseClientFactory['createAdmin']>,
  logger: Logger,
  tenantId: string,
  membershipIds: string[],
): Promise<Map<string, EmployeeRef>> {
  if (membershipIds.length === 0) return new Map();
  const names = new Map<string, EmployeeRef>();
  // A month read is uncapped, so the id list can be long: de-duplicate, and
  // read in chunks so one request never builds a URL past proxy limits.
  const unique = [...new Set(membershipIds)];
  for (let i = 0; i < unique.length; i += 100) {
    const { data, error } = await admin
      .from('memberships')
      .select(
        'id, user_id, is_owner, status, join_date, exit_date, users!memberships_user_id_fkey(name)',
      )
      .eq('tenant_id', tenantId)
      .in('id', unique.slice(i, i + 100));
    if (error) {
      logger.error('Failed to read the membership names:', { error });
      return new Map();
    }
    for (const row of (data ?? []) as unknown as Array<{
      id: string;
      user_id: string;
      is_owner: boolean;
      status: string;
      join_date: string | null;
      exit_date: string | null;
      users: { name: string | null } | null;
    }>) {
      names.set(row.id, {
        userId: row.user_id,
        name: row.users?.name ?? null,
        exitDate: row.exit_date ?? null,
        isOwner: row.is_owner === true,
        status: row.status,
        joinDate: row.join_date ?? null,
      });
    }
  }
  return names;
}
