/**
 * The run's money arithmetic (SPEC §Run arithmetic) — pure, no I/O. Every
 * emitted figure is rounded ONCE (half-up, formula.ts); intermediates stay
 * unrounded floats.
 */
import { moneyText } from './formula';
import { annualTax, tdsPerMonth } from './statutory';

/**
 * Earnings for the period: the evaluated structure amount ÷ divisor ×
 * (payable − LOP) — the daily wage stays unrounded, half-up rounding lands
 * once on the line. A full month with no LOP yields exactly the structure
 * amount under every divisor.
 */
export function earnings(
  structureAmount: number,
  divisor: number,
  paidDays: number,
): string {
  return moneyText((structureAmount / divisor) * paidDays);
}

/** One earning line: the component's evaluated amount prorated the same way. */
export function earnedLine(
  componentAmount: number,
  divisor: number,
  paidDays: number,
): string {
  return moneyText((componentAmount / divisor) * paidDays);
}

export interface DeductionLine {
  source: string;
  amount: number;
  /** The payroll_recovery_lines row this line absorbs (23-9): the engine
   *  reconciles the row's outstanding by id, never positionally — two rows
   *  whose outstanding order disagrees with created_at order must not
   *  mis-pair, and non-recovery lines never carry one. */
  recoveryId?: string;
}

/**
 * The TDS projection: the CURRENT monthly structure × the months of
 * employment in the FY (never the post-LOP period gross), plus the signed
 * extra-payment amounts of the run month AND the Applied lines of earlier
 * months of the same FY (28-12 — they join the projection's annual), less
 * the standard deduction, less the TDS already deducted in
 * the FY's prior periods, spread over the remaining FY months INCLUDING the
 * run month. A leaver's FINAL run passes remainingFyMonths = 1 (the engine
 * resolves the owner rule): the full remaining estimate deducts on that run
 * — the calendar-based fyRemaining would otherwise spread it over months
 * the leaver will never work.
 */
export function tdsProjection(inputs: {
  monthlyStructure: number;
  monthsEmployedInFy: number;
  remainingFyMonths: number;
  priorFyTds: number;
  /** The FY's signed extra-payment amounts (this month + earlier Applied), defaulting to none. */
  offCycleAnnual?: number;
}): string {
  const annual =
    inputs.monthlyStructure * inputs.monthsEmployedInFy +
    (inputs.offCycleAnnual ?? 0);
  const taxable = annual - 75000;
  const assessed = taxable > 0 ? annualTax(taxable.toFixed(2)).total : '0.00';
  const remainingTotal = Math.max(0, Number(assessed) - inputs.priorFyTds);
  if (remainingTotal === 0) return '0.00';
  return tdsPerMonth(remainingTotal.toFixed(2), inputs.remainingFyMonths);
}

/** The three money columns a payslip row carries — the only fields the run's
 *  totals read (never recomputed from structures or attendance). */
export interface PayslipMoneyRow {
  gross_earnings: string;
  total_deductions: string;
  net_wages: string;
}

/** What the run's payslips add up to, as money text (2 dp). */
export interface RunTotals {
  /** Net pay the owner is approving — the month's actual payout. */
  netPay: string;
  grossEarnings: string;
  totalDeductions: string;
}

/**
 * The month's money totals from the payslips the run created, summed from
 * their stored columns. An all-skipped run sums an empty list and reports
 * "0.00" — the run paid nothing, which is a fact, not an unknown.
 */
export function payslipTotals(rows: PayslipMoneyRow[]): RunTotals {
  const sum = (pick: (row: PayslipMoneyRow) => string): string =>
    moneyText(rows.reduce((total, row) => total + Number(pick(row)), 0));
  return {
    netPay: sum((row) => row.net_wages),
    grossEarnings: sum((row) => row.gross_earnings),
    totalDeductions: sum((row) => row.total_deductions),
  };
}

/** Months of employment inside FY 2026-27 (April 2026 – March 2027): the
 * span from the later of (FY start, join month) to the earlier of (FY end,
 * exit month) — future employment months count (the projection is annual). */
export function monthsEmployedInFy(
  joinDate: string | null,
  exitDate: string | null,
): number {
  const FY_START = '2026-04';
  const FY_END = '2027-03';
  const begin =
    joinDate && joinDate.slice(0, 7) > FY_START
      ? joinDate.slice(0, 7)
      : FY_START;
  const end =
    exitDate && exitDate.slice(0, 7) < FY_END ? exitDate.slice(0, 7) : FY_END;
  if (begin > end) return 0;
  const [by, bm] = begin.split('-').map(Number);
  const [ey, em] = end.split('-').map(Number);
  return (ey - by) * 12 + (em - bm) + 1;
}
