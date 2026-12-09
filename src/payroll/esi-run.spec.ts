import { esiForMember, esiRowFromDb, type EsiConfigRow } from './esi-run';
import { ESI_GOVT_DEFAULTS } from './esi-statutory';
import { esiBaseWithOffCycle, type OffCycleLine } from './offcycle-math';

const line = (
  amount: number,
  tag: 'wage' | 'bonus',
  id = 'l1',
): OffCycleLine => ({
  id,
  membershipId: 'm1',
  label: 'x',
  amount,
  tag,
  status: 'staged',
});

const row = (over: Partial<EsiConfigRow> = {}): EsiConfigRow => ({
  ...ESI_GOVT_DEFAULTS,
  effectiveFrom: '2026-01-01',
  covered: true,
  updatedAt: '2026-01-01T00:00:00Z',
  ...over,
});

const member = (over: Partial<Parameters<typeof esiForMember>[0]> = {}) =>
  esiForMember({
    config: row(),
    hasIpNumber: true,
    excluded: false,
    contract: { gross: 30000, basic: 20000 },
    earned: { gross: 30000, basic: 20000 },
    offCycle: [],
    paidDays: 30,
    ...over,
  });

describe('esiForMember — who is covered', () => {
  it('covered: basic base ₹20,000 → ₹150 / ₹650, even with gross over the ceiling', () => {
    expect(member()).toMatchObject({
      covered: true,
      employee: '150.00',
      employer: '650.00',
      wages: '20000.00',
      missingIpNumber: false,
    });
  });

  it('no config row for the month = ESI off', () => {
    expect(member({ config: undefined })).toMatchObject({
      covered: false,
      employee: '0.00',
      employer: '0.00',
      missingIpNumber: false,
    });
  });

  it('switch off = ESI off, and no missing-number warning', () => {
    expect(
      member({ config: row({ covered: false }), hasIpNumber: false }),
    ).toMatchObject({
      covered: false,
      missingIpNumber: false,
    });
  });

  it('no IP number: nothing deducted and flagged for the run warning', () => {
    expect(member({ hasIpNumber: false })).toMatchObject({
      covered: false,
      employee: '0.00',
      employer: '0.00',
      missingIpNumber: true,
    });
  });

  it('excluded employee: nothing deducted, no warning', () => {
    expect(member({ excluded: true })).toMatchObject({
      covered: false,
      employee: '0.00',
      employer: '0.00',
      missingIpNumber: false,
    });
  });

  it('wage base gross judges coverage on gross (30,000 > 21,000)', () => {
    expect(member({ config: row({ wageBase: 'gross' }) }).covered).toBe(false);
  });

  it('wage base basic ignores a high gross', () => {
    expect(member({ config: row({ wageBase: 'basic' }) }).covered).toBe(true);
  });

  it('contract over the ceiling is not covered even if unpaid days shrink the earned wage', () => {
    const r = member({
      contract: { gross: 30000, basic: 25000 },
      earned: { gross: 10000, basic: 8333 },
      paidDays: 10,
    });
    expect(r.covered).toBe(false);
    expect(r.employee).toBe('0.00');
  });
});

describe('esiForMember — override', () => {
  it('replaces the employee figure; the employer share stays computed', () => {
    const r = member({ override: 99 });
    expect(r.employee).toBe('99.00');
    expect(r.employer).toBe('650.00');
  });

  it('an override of 0 is honoured (not treated as absent)', () => {
    expect(member({ override: 0 }).employee).toBe('0.00');
  });

  it('never creates eligibility for someone over the ceiling', () => {
    const r = member({
      override: 500,
      contract: { gross: 30000, basic: 25000 },
    });
    expect(r).toMatchObject({
      covered: false,
      employee: '0.00',
      employer: '0.00',
    });
  });

  it('an override replaces the daily-wage waiver instead of contradicting it', () => {
    const r = member({
      contract: { gross: 5000, basic: 5000 },
      earned: { gross: 5000, basic: 5000 },
      override: 40,
    });
    expect(r.employee).toBe('40.00');
    expect(r.exempt).toBe(false);
  });

  it('no usable contract wage (NaN) is not covered, never silently eligible', () => {
    const r = member({ contract: { gross: NaN, basic: NaN } });
    expect(r).toMatchObject({ covered: false, employee: '0.00' });
  });

  it('never overrides an exclusion or a missing number', () => {
    expect(member({ override: 500, excluded: true }).employee).toBe('0.00');
    expect(member({ override: 500, hasIpNumber: false }).employee).toBe('0.00');
  });
});

describe('esiBaseWithOffCycle', () => {
  const earned = { gross: 30000, basic: 20000 };

  it('basic: adds wage-tagged earnings, ignores bonus-tagged', () => {
    expect(
      esiBaseWithOffCycle('basic', earned, [
        line(1000, 'wage'),
        line(500, 'bonus', 'l2'),
      ]),
    ).toBe(21000);
  });

  it('gross: removes bonus-tagged earnings (the earned gross already includes them)', () => {
    expect(
      esiBaseWithOffCycle('gross', earned, [
        line(1000, 'wage'),
        line(500, 'bonus', 'l2'),
      ]),
    ).toBe(29500);
  });

  it('a recovery (negative line) never cuts the wage', () => {
    expect(esiBaseWithOffCycle('basic', earned, [line(-700, 'wage')])).toBe(
      20000,
    );
    expect(esiBaseWithOffCycle('gross', earned, [line(-700, 'bonus')])).toBe(
      30000,
    );
  });

  it('no lines = the earned wage unchanged', () => {
    expect(esiBaseWithOffCycle('basic', earned, [])).toBe(20000);
    expect(esiBaseWithOffCycle('gross', earned, [])).toBe(30000);
  });

  it('a wage arrear lifts the share but cannot flip coverage', () => {
    // contract basic 20,000 (covered); a 3,000 arrear → shares on 23,000
    const r = member({ offCycle: [line(3000, 'wage')] });
    expect(r.covered).toBe(true);
    expect(r.wages).toBe('23000.00');
    expect(r.employee).toBe('173.00'); // 172.5 up
  });
});

describe('esiRowFromDb', () => {
  it('turns numeric columns into fixed-decimal text', () => {
    expect(
      esiRowFromDb({
        effective_from: '2026-04-01',
        covered: true,
        employee_rate: 0.75,
        employer_rate: 3.25,
        wage_ceiling: 21000,
        daily_wage_exemption: 176,
        wage_base: 'basic',
        rounding: 'up',
        updated_at: '2026-04-01T00:00:00Z',
      }),
    ).toEqual({
      effectiveFrom: '2026-04-01',
      covered: true,
      employeeRate: '0.7500',
      employerRate: '3.2500',
      wageCeiling: '21000.00',
      dailyWageExemption: '176.00',
      wageBase: 'basic',
      rounding: 'up',
      updatedAt: '2026-04-01T00:00:00Z',
    });
  });

  it('a non-true covered value is false', () => {
    expect(esiRowFromDb({ covered: null } as never).covered).toBe(false);
  });
});
