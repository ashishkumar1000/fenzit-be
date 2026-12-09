import { moneyText, roundMoney } from './formula';
import type { DeductionLine } from './run-math';

/**
 * The net-floor deduction assignment (28-12): deductions are taken in full,
 * in this order — PF, ESI, TDS, the salary heads, older recovery-ledger rows
 * (oldest month first, the caller sorts), then this month's extra-payment
 * recoveries (creation order) — until net pay reaches ₹0.00. Nothing is
 * scaled; whatever a head or an extra recovery could not take is returned as
 * `carried` for the next run. A ledger row keeps its own outstanding balance.
 * No proportional cap anywhere.
 */

export interface NetFloorInput {
  /** Post-LOP gross including extra-payment earnings. */
  gross: number;
  /** pf_employee after any override. */
  pf: number;
  /** esi_employee after any override. */
  esi: number;
  /** tds after any override. */
  tds: number;
  /** source 'head:<name>', in engine order. */
  heads: DeductionLine[];
  /** source 'recovery:<month>' with recoveryId, oldest month first. */
  ledger: DeductionLine[];
  /** source 'offcycle-recovery:<id>:<label>', creation order. */
  extras: DeductionLine[];
}

export interface NetFloorResult {
  /** Payslip-ready deduction lines, in the order they were taken. */
  lines: DeductionLine[];
  totalDeductions: string;
  /** Never below 0.00. */
  netWages: string;
  /** recoveryId -> the amount that ledger row actually absorbed. */
  absorbedByRow: Map<string, number>;
  /** Unabsorbed heads + extra recoveries ('0.00' when none). */
  carried: string;
  /** What the extra-payment recoveries actually deducted. */
  extrasRecovered: string;
  /** Unabsorbed ESI employee share ('0.00' when none). */
  esiShort: string;
  /** Unabsorbed TDS ('0.00' when none). */
  tdsShort: string;
}

export function netFloor(input: NetFloorInput): NetFloorResult {
  let remaining = roundMoney(Math.max(0, input.gross));
  const lines: DeductionLine[] = [];
  const take = (amount: number): number => {
    const taken = roundMoney(Math.min(Math.max(0, amount), remaining));
    remaining = roundMoney(remaining - taken);
    return taken;
  };

  // PF, ESI, then TDS — all always emitted so the snapshot columns read
  // them even when the floor left them at zero.
  const pf = take(input.pf);
  lines.push({ source: 'pf_employee', amount: pf });
  const esiTaken = take(input.esi);
  lines.push({ source: 'esi_employee', amount: esiTaken });
  const tdsTaken = take(input.tds);
  lines.push({ source: 'tds', amount: tdsTaken });

  let carried = 0;
  for (const head of input.heads) {
    const taken = take(head.amount);
    carried = roundMoney(carried + roundMoney(head.amount - taken));
    if (taken > 0 || head.amount === 0) {
      lines.push({ source: head.source, amount: taken });
    }
  }

  const absorbedByRow = new Map<string, number>();
  for (const row of input.ledger) {
    const absorbed = take(row.amount);
    if (row.recoveryId) absorbedByRow.set(row.recoveryId, absorbed);
    // A row that absorbed nothing stays off the slip; its own outstanding
    // balance already carries the remainder.
    if (absorbed > 0) {
      lines.push({
        source: row.source,
        amount: absorbed,
        recoveryId: row.recoveryId,
      });
    }
  }

  let extrasRecovered = 0;
  for (const extra of input.extras) {
    const taken = take(extra.amount);
    extrasRecovered = roundMoney(extrasRecovered + taken);
    carried = roundMoney(carried + roundMoney(extra.amount - taken));
    if (taken > 0) {
      lines.push({ source: extra.source, amount: taken });
    }
  }

  const total = roundMoney(lines.reduce((sum, l) => sum + l.amount, 0));
  return {
    lines,
    totalDeductions: moneyText(total),
    netWages: moneyText(Math.max(0, remaining)),
    absorbedByRow,
    carried: moneyText(carried),
    extrasRecovered: moneyText(extrasRecovered),
    esiShort: moneyText(roundMoney(Math.max(0, input.esi - esiTaken))),
    tdsShort: moneyText(roundMoney(Math.max(0, input.tds - tdsTaken))),
  };
}
