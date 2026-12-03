import { HttpException, HttpStatus } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { ErrorCode } from '../common/enums/error-code.enum';
import { payrollRunAdvisoryKey } from '../common/pg/advisory-keys';
import { monthLabel } from '../common/month-label';

/**
 * The payroll-lock date gate (23-7; 28-3 removed the cut-off), attendance-
 * local: once a salary month is locked, every attendance and leave date in
 * it (the 1st to the last day) is final, and an edit of one is refused with
 * 409 PAYROLL_MONTH_LOCKED. Dates in unlocked months stay editable.
 *
 * Plain table reads only — no import from payroll/ internals (the same seam
 * every other module keeps).
 *
 * The range form (assertPayrollDatesEditable) serves the multi-date leave
 * writes: a request whose dates span months is refused WHOLE when any one of
 * its dates is frozen. The probe form (hasFrozenPayrollDate) serves the one
 * path that must never throw: the check-in's leave auto-cancel runs inside
 * the check-in transaction, so on a frozen date it skips the cancel instead
 * of failing the check-in. The subset form (frozenPayrollDates) serves the
 * disable sweep, which carves frozen dates out.
 */

function lockedError(message: string): HttpException {
  return new HttpException(
    { error_code: ErrorCode.PAYROLL_MONTH_LOCKED, message },
    HttpStatus.CONFLICT,
  );
}

/**
 * The one resolution body behind all three surfaces: which of `dates` sit in
 * a locked month. Answers date → its month for every frozen date.
 *
 * Serialization: the gate takes a shared xact advisory lock on each date's
 * month payroll-run key BEFORE reading the lock rows — the lock service and
 * the run engine take the same key exclusively, so no lock insert nor run
 * write can land between this read and the caller's commit (the shared lock
 * holds to COMMIT). Shared locks never conflict with each other, so no
 * cross-caller cycle is possible.
 *
 * Runs inside the caller's transaction. Empty input resolves to an empty map.
 */
async function frozenFacts(
  tx: PoolClient,
  tenantId: string,
  dates: string[],
): Promise<Map<string, string>> {
  const frozen = new Map<string, string>();
  if (dates.length === 0) return frozen;

  const months = [...new Set(dates.map((d) => d.slice(0, 7)))].sort();
  for (const month of months) {
    await tx.query(
      `select pg_advisory_xact_lock_shared(hashtextextended($1::text, 0))`,
      [payrollRunAdvisoryKey(tenantId, month)],
    );
  }
  const lockRes = await tx.query<{ month: string }>(
    `select month from public.payroll_month_locks
     where tenant_id = $1::uuid and month = any($2::text[])`,
    [tenantId, months],
  );
  if (lockRes.rows.length === 0) return frozen;
  const locked = new Set(lockRes.rows.map((r) => r.month));

  for (const d of dates) {
    const month = d.slice(0, 7);
    if (locked.has(month)) frozen.set(d, month);
  }
  return frozen;
}

/**
 * 409 when `workDate` sits in a locked payroll month; otherwise resolve.
 * The corrections surface (put + delete) calls this single-date form.
 */
export function assertPayrollDateEditable(
  tx: PoolClient,
  tenantId: string,
  workDate: string,
): Promise<void> {
  return assertPayrollDatesEditable(tx, tenantId, [workDate], 'corrected');
}

/**
 * 409 when ANY date in `dates` sits in a locked payroll month. The leave
 * write paths call this range form — a request is applied/approved whole or
 * not at all. The refusal names the EARLIEST frozen date.
 */
export function assertPayrollDatesEditable(
  tx: PoolClient,
  tenantId: string,
  dates: string[],
  noun = 'changed',
): Promise<void> {
  return (async () => {
    const frozen = await frozenFacts(tx, tenantId, dates);
    if (frozen.size === 0) return;
    const earliest = [...frozen.keys()].sort()[0];
    const month = frozen.get(earliest)!;
    throw lockedError(
      `${monthLabel(month)} is locked for payroll — ${earliest} can no longer be ${noun}`,
    );
  })();
}

/**
 * Non-throwing probe: does ANY of `dates` sit in a locked payroll month?
 * It never answers the business 409 — the check-in's leave auto-cancel
 * skips the cancel on a frozen date instead of failing the check-in. (Real
 * DB failures still reject; the caller fails loud on those, as it should.)
 */
export function hasFrozenPayrollDate(
  tx: PoolClient,
  tenantId: string,
  dates: string[],
): Promise<boolean> {
  return frozenFacts(tx, tenantId, dates).then((f) => f.size > 0);
}

/**
 * The FULL frozen subset of `dates` — for callers that must carve a write
 * around the lock rather than refuse it wholesale: the disable sweep
 * cancels an employee's approved days from today onward, and a frozen date
 * among them is SKIPPED (logged) while the rest still cancel. Same
 * non-throwing contract as the probe.
 */
export function frozenPayrollDates(
  tx: PoolClient,
  tenantId: string,
  dates: string[],
): Promise<Set<string>> {
  return frozenFacts(tx, tenantId, dates).then((f) => new Set(f.keys()));
}
