/**
 * The off-cycle line's run arithmetic (CAP-10, 23-9) — pure, no I/O. The
 * engine reads the month's lines and hands each member's slice to these
 * helpers; every emitted figure is rounded ONCE (half-up, formula.ts) and
 * intermediates stay unrounded.
 *
 * Shape of a line (payroll_off_cycle_lines): a positive amount is an EARNING
 * (a flat, never-prorated addition to the wage-period gross), and a negative
 * amount is a RECOVERY (a deduction; acknowledged server-side at staging and
 * floored by net-floor.ts on the run).
 */
import { moneyText } from './formula';
import type { DeductionLine } from './run-math';

/** The payslip deduction-line prefix for a negative off-cycle line.
 * Deliberately NOT `recovery:` — the engine reconciles payroll_recovery_lines
 * rows by the recoveryId field, but the payslip's "others" grouping matches
 * prefixes, and a colliding prefix would also be read as a recovery row. */
export const OFFCYCLE_DEDUCTION_PREFIX = 'offcycle-recovery:';

export interface OffCycleLine {
  id: string;
  membershipId: string;
  label: string;
  /** Signed: positive = earning, negative = recovery. Never zero (DDL check). */
  amount: number;
  tag: 'wage' | 'bonus';
  status: 'staged' | 'applied';
}

/** The member's lines, in stable created_at order (the caller sorts). */
export function offCycleFor(
  lines: OffCycleLine[],
  membershipId: string,
): OffCycleLine[] {
  return lines.filter((l) => l.membershipId === membershipId);
}

/** Positive lines join the payslip's earning break-up as flat entries. */
export function offCycleEarningEntries(
  lines: OffCycleLine[],
): Array<{ name: string; amount: string }> {
  return lines
    .filter((l) => l.amount > 0)
    .map((l) => ({
      name: l.label,
      amount: moneyText(l.amount),
    }));
}

/** The flat amounts the member's positive lines add to the period gross. */
export function offCycleEarningsTotal(lines: OffCycleLine[]): number {
  return lines.reduce((sum, l) => (l.amount > 0 ? sum + l.amount : sum), 0);
}

/** Negative lines join the deduction set as recovery-style entries; the
 *  source carries the line id so two same-label recoveries never collide. */
export function offCycleDeductionEntries(
  lines: OffCycleLine[],
): DeductionLine[] {
  return lines
    .filter((l) => l.amount < 0)
    .map((l) => ({
      source: `${OFFCYCLE_DEDUCTION_PREFIX}${l.id}:${l.label}`,
      amount: Math.abs(l.amount),
    }));
}

/**
 * The PF base join (CAP-10): a wage-tagged earning is arrear/correction —
 * it joins the earned basic as PF wages for the period; bonus never does.
 * The ceiling binds downstream (pfDeduction), not here.
 */
export function pfBaseWithOffCycle(
  earnedBasic: number,
  lines: OffCycleLine[],
): number {
  return lines.reduce(
    (base, l) => (l.amount > 0 && l.tag === 'wage' ? base + l.amount : base),
    earnedBasic,
  );
}

/**
 * The ESI contribution wage under the owner's wage base (CAP-10). Basic: the
 * earned basic plus wage-tagged earnings (arrear/correction is wages for the
 * period). Gross: the earned gross — which already carries every positive
 * line — less the bonus-tagged ones. A negative recovery never reduces it
 * (it is a deduction, not a wage cut). The coverage test never uses this: it
 * runs on the contract wage, so an extra can never flip eligibility.
 */
export function esiBaseWithOffCycle(
  base: 'gross' | 'basic',
  earned: { gross: number; basic: number },
  lines: OffCycleLine[],
): number {
  const positive = lines.filter((l) => l.amount > 0);
  if (base === 'gross') {
    return positive.reduce(
      (wage, l) => (l.tag === 'bonus' ? wage - l.amount : wage),
      earned.gross,
    );
  }
  return positive.reduce(
    (wage, l) => (l.tag === 'wage' ? wage + l.amount : wage),
    earned.basic,
  );
}

/**
 * The TDS annual join (CAP-10): every line — signed — joins the projection's
 * annual income (the one monthly-amount lever the projection has), which the
 * spread then amortises over the remaining FY months.
 */
export function tdsAnnualWithOffCycle(
  structureAnnual: number,
  lines: OffCycleLine[],
): number {
  return structureAnnual + lines.reduce((sum, l) => sum + l.amount, 0);
}

/**
 * The final-run owner rule (CAP-6/10): the leaver's LAST slip — the run of
 * the month the exit date falls in — is the final run.
 */
export function isFinalRun(exitDate: string | null, month: string): boolean {
  return exitDate !== null && exitDate.slice(0, 7) === month;
}
