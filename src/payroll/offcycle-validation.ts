import { ConflictException, Logger } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { ErrorCode } from '../common/enums/error-code.enum';
import type { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import type { PgPoolFactory } from '../common/pg/pg-pool.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { monthLabel } from '../common/month-label';
import { internalError, validationError } from './payroll.helpers';
import type {
  PayrollMonthStatusService,
  SalaryMonthFacts,
} from './payroll-month-status.service';

type AdminClient = ReturnType<SupabaseClientFactory['createAdmin']>;

const MONTH_SHAPE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** Zero rejected; a negative line is a recovery and needs the
 *  employer-liability acknowledgment — enforced server-side. A label that
 *  trims to nothing would die on the DDL's btrim check as an unmapped
 *  23514 — refuse it here in plain English. */
export function assertAmount(amount: number, acknowledged: boolean): void {
  // IsNumber accepts NaN and JSON's 1e999 (Infinity) — neither is money.
  if (!Number.isFinite(amount)) {
    throw validationError('amount must be a real number');
  }
  if (amount === 0) {
    throw validationError(
      'An extra payment cannot be ₹0. Use a positive amount to pay, or a negative amount to recover.',
    );
  }
  // numeric(18,2) tops out at 99,999,999,999,999.99, but a rupee amount past
  // ₹10,00,000,00,000 (one lakh crore) times 100 leaves the safe-integer
  // range the recovery maths relies on. Refuse it here, never in the DB.
  if (Math.abs(amount) > 1_000_000_000_000) {
    throw validationError('amount is too large');
  }
  if (amount < 0 && !acknowledged) {
    throw validationError(
      'To recover money, confirm that the company takes responsibility for this deduction.',
    );
  }
}

export function assertLabel(label: string | undefined): void {
  if (label !== undefined && label.trim().length === 0) {
    throw validationError('label is required');
  }
}

export function assertMonthShape(month: string): void {
  if (!MONTH_SHAPE.test(month)) {
    throw validationError('month must be a real month written as YYYY-MM');
  }
}

/** Company-local today, from the database clock (never the server's). */
export function tenantToday(
  pg: PgPoolFactory,
  tenantId: string,
): Promise<string> {
  return pg.withTransaction(async (tx) => {
    const res = await tx.query<{ today: string }>(
      `select coalesce(
         (select (now() at time zone (select timezone from public.tenants
                   where id = $1::uuid))::date::text),
         (select (now() at time zone 'UTC')::date::text)
       ) as today`,
      [tenantId],
    );
    return res.rows[0]?.today ?? '';
  });
}

/** The edit month rule (23-9, unchanged): the current open month or an
 *  earlier unlocked month within the runnable bound. Used only by update
 *  until 28-9 replaces it. */
export async function assertEditableMonth(
  pg: PgPoolFactory,
  monthStatus: PayrollMonthStatusService,
  user: RequestUser,
  tenantId: string,
  month: string,
): Promise<void> {
  assertMonthShape(month);
  const today = await tenantToday(pg, tenantId);
  if (month > today.slice(0, 7)) {
    throw validationError(
      `${month} has not started yet — off-cycle lines target the current open month or an earlier one`,
    );
  }
  const status = await monthStatus.monthStatus(user, month);
  if (status.firstPayrollMonth !== null && month < status.firstPayrollMonth) {
    throw validationError(status.notRunnableReason ?? '');
  }
}

/**
 * The add rule (28-7): extra payments belong to the current salary month.
 * A locked month answers "locked" first, so a reader is never told the month
 * is wrong when the real answer is that it is final.
 */
export function assertAddableMonth(
  facts: SalaryMonthFacts,
  month: string,
): void {
  if (facts.lockedMonths.has(month)) {
    throw new ConflictException({
      error_code: ErrorCode.PAYROLL_MONTH_LOCKED,
      message: `${monthLabel(month)} is locked.`,
    });
  }
  if (month !== facts.salaryMonth) {
    throw new ConflictException({
      error_code: ErrorCode.PAYROLL_NOT_SALARY_MONTH,
      message: `Extra payments can only be added to ${monthLabel(facts.salaryMonth)}`,
    });
  }
}

/**
 * The employee half of the add: one tenant-scoped read, then role/status
 * checked in code so a refusal can name the person. An id outside this
 * company reads as no row and gets the generic sentence — never a 404 and
 * never another company's name.
 */
export async function loadActiveEmployee(
  admin: AdminClient,
  logger: Logger,
  tenantId: string,
  membershipId: string,
  month: string,
): Promise<{ userId: string; name: string | null }> {
  const { data, error } = await admin
    .from('memberships')
    .select('id, user_id, role, status, users!memberships_user_id_fkey(name)')
    .eq('id', membershipId)
    .eq('tenant_id', tenantId)
    .maybeSingle<{
      id: string;
      user_id: string;
      role: string;
      status: string;
      users: { name: string | null } | null;
    }>();
  if (error) {
    logger.error('Failed to read the membership:', { error });
    throw internalError('Failed to add the extra payment');
  }
  if (!data) throw validationError('This person is not an active employee.');
  const name = data.users?.name ?? null;
  const who = name ?? 'This employee';
  if (data.role !== 'employee' || data.status !== 'active') {
    throw validationError(`${who} is not an active employee.`);
  }

  const { data: structure, error: structureError } = await admin
    .from('salary_structures')
    .select('effective_from')
    .eq('membership_id', membershipId)
    .eq('tenant_id', tenantId)
    .lte('effective_from', `${month}-01`)
    .order('effective_from', { ascending: false })
    .limit(1);
  if (structureError) {
    logger.error('Failed to read the salary structures:', {
      error: structureError,
    });
    throw internalError('Failed to add the extra payment');
  }
  if (
    !structure ||
    (structure as Array<{ effective_from: string }>).length === 0
  ) {
    throw validationError(
      `${who} has no salary set up for ${monthLabel(month)}. Set up their salary first.`,
    );
  }
  return { userId: data.user_id, name };
}

/** The lock re-check, under the advisory key (the lock service takes the
 *  same key for its decide+insert, so this cannot read stale). */
export async function assertMonthUnlocked(
  tx: Pick<PoolClient, 'query'>,
  tenantId: string,
  month: string,
): Promise<void> {
  const res = await tx.query<{ month: string }>(
    `select month from public.payroll_month_locks
      where tenant_id = $1::uuid and month = $2`,
    [tenantId, month],
  );
  if (res.rows.length > 0) {
    throw new ConflictException({
      error_code: ErrorCode.PAYROLL_MONTH_LOCKED,
      message: `${monthLabel(month)} is locked.`,
    });
  }
}

/** A queued or running run for the month refuses the write (28-7). Call it
 *  inside a transaction that already holds the month's advisory key. */
export async function assertNoRunInProgress(
  tx: Pick<PoolClient, 'query'>,
  tenantId: string,
  month: string,
): Promise<void> {
  const res = await tx.query<{ id: string }>(
    `select id from public.payroll_runs
      where tenant_id = $1::uuid and month = $2 and status in ('queued', 'running')
      limit 1`,
    [tenantId, month],
  );
  if (res.rows.length > 0) {
    throw new ConflictException({
      error_code: ErrorCode.PAYROLL_RUN_IN_PROGRESS,
      message: `Payroll is running for ${monthLabel(month)}. Try again once it finishes.`,
    });
  }
}

// The recovery rules live in their own module to keep this file small;
// re-exported here so every consumer imports the same names from one place.
export {
  assertRecoveryFits,
  storedTag,
  type RecoveryFit,
} from './offcycle-recovery';
