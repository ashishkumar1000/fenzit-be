import {
  OFFCYCLE_DEDUCTION_PREFIX,
  isFinalRun,
  offCycleDeductionEntries,
  offCycleEarningEntries,
  offCycleEarningsTotal,
  offCycleFor,
  pfBaseWithOffCycle,
  tdsAnnualWithOffCycle,
  type OffCycleLine,
} from './offcycle-math';

/**
 * The off-cycle run arithmetic (23-9): the flat earning join, the wage-tag
 * PF base join, the signed TDS annual join, and the final-run owner rule.
 * The net-floor boundaries live in net-floor.spec.ts. QA mindset.
 */

const line = (overrides: Partial<OffCycleLine> = {}): OffCycleLine => ({
  id: 'line-1',
  membershipId: 'm-1',
  label: 'Festival bonus',
  amount: 5000,
  tag: 'bonus',
  status: 'staged',
  ...overrides,
});

describe('offcycle-math — the line joins', () => {
  it('positive lines join the earning break-up as FLAT entries, never prorated', () => {
    const entries = offCycleEarningEntries([
      line({ amount: 5000, label: 'Festival bonus' }),
      line({ id: 'l2', amount: 250.5, label: ' Arrear ' }),
    ]);
    expect(entries).toEqual([
      { name: 'Festival bonus', amount: '5000.00' },
      { name: ' Arrear ', amount: '250.50' },
    ]);
  });

  it('offCycleFor keeps only the member’s lines, preserving order', () => {
    const lines = [
      line({ id: 'a', membershipId: 'm-1' }),
      line({ id: 'b', membershipId: 'm-2' }),
      line({ id: 'c', membershipId: 'm-1' }),
    ];
    expect(offCycleFor(lines, 'm-1').map((l) => l.id)).toEqual(['a', 'c']);
    expect(offCycleFor(lines, 'm-3')).toEqual([]);
    expect(offCycleFor([], 'm-1')).toEqual([]);
  });

  it('negative lines never appear as earnings and never join the gross', () => {
    const entries = offCycleEarningEntries([line({ amount: -1200 })]);
    expect(entries).toEqual([]);
    expect(offCycleEarningsTotal([line({ amount: -1200 })])).toBe(0);
    expect(offCycleEarningsTotal([line({ amount: 5000 })])).toBe(5000);
  });

  it('negative lines join the capped deductions with the dedicated prefix and a positive amount', () => {
    const entries = offCycleDeductionEntries([
      line({ amount: -1200, label: 'Advance clawback' }),
    ]);
    expect(entries).toEqual([
      {
        source: `${OFFCYCLE_DEDUCTION_PREFIX}line-1:Advance clawback`,
        amount: 1200,
      },
    ]);
    expect(OFFCYCLE_DEDUCTION_PREFIX.startsWith('recovery:')).toBe(false);
  });

  it('the PF base join: wage-tagged positives join, bonus never does, negatives never do', () => {
    const lines = [
      line({ amount: 3000, tag: 'wage' }),
      line({ id: 'l2', amount: 5000, tag: 'bonus' }),
      line({ id: 'l3', amount: -1000, tag: 'wage' }),
    ];
    expect(pfBaseWithOffCycle(17307.69, lines)).toBe(20307.69);
    expect(
      pfBaseWithOffCycle(17307.69, [line({ amount: 5000, tag: 'bonus' })]),
    ).toBe(17307.69);
    expect(pfBaseWithOffCycle(0, [line({ amount: 3000, tag: 'wage' })])).toBe(
      3000,
    );
  });

  it('the TDS annual join takes the SIGNED sum (a recovery reduces the projection)', () => {
    expect(tdsAnnualWithOffCycle(336000, [line({ amount: 5000 })])).toBe(
      341000,
    );
    expect(tdsAnnualWithOffCycle(336000, [line({ amount: -5000 })])).toBe(
      331000,
    );
    expect(tdsAnnualWithOffCycle(336000, [])).toBe(336000);
  });
});

describe('offcycle-math — the final-run owner rule', () => {
  it('an exit in the run month makes THAT run final — every day of the exit month', () => {
    expect(isFinalRun('2026-10-25', '2026-10')).toBe(true);
    expect(isFinalRun('2026-10-27', '2026-10')).toBe(true);
    expect(isFinalRun('2026-10-25', '2026-11')).toBe(false);
    expect(isFinalRun('2026-10-27', '2026-11')).toBe(false);
  });

  it('the successor month never runs a leaver whose employment ended the month before — the empty payable window skips them, so finality belongs to the exit month (2026-11-18 review: the day-based LOP ownership must not govern which slip is final)', () => {
    // The old rule handed finality for an Oct-27 exit to November — but
    // November's run skips the leaver, leaving the TDS spread over months
    // they never work and recoveries unsettled.
    expect(isFinalRun('2026-10-27', '2026-10')).toBe(true);
    expect(isFinalRun('2026-10-27', '2026-11')).toBe(false);
  });

  it('no exit date is never a final run; an unrelated month never is either', () => {
    expect(isFinalRun(null, '2026-10')).toBe(false);
    expect(isFinalRun('2026-10-10', '2026-12')).toBe(false);
    expect(isFinalRun('2026-10-10', '2026-10')).toBe(true); // pre-cutoff exit: own month
  });
});
