import {
  ESI_GOVT_DEFAULTS,
  esiDeduction,
  type EsiConfigValues,
} from './esi-statutory';

/**
 * ESI maths from the requirement: employee 0.75% / employer 3.25% of the
 * wage, covered only up to the ceiling on the contract wage, the employee
 * share waived at or under the daily-wage exemption. Money is exact — the
 * float trap (0.0075 × 20000 = 150.00000000000003) must never push a clean
 * ₹150.00 up to ₹151.
 */
const cfg = (over: Partial<EsiConfigValues> = {}): EsiConfigValues => ({
  ...ESI_GOVT_DEFAULTS,
  ...over,
});
const calc = (
  wage: number,
  over: Partial<EsiConfigValues> = {},
  extra: { eligibilityWage?: number; paidDays?: number } = {},
) =>
  esiDeduction({
    eligibilityWage: extra.eligibilityWage ?? wage,
    contributionWage: wage,
    paidDays: extra.paidDays ?? 30,
    config: cfg(over),
  });

describe('esiDeduction', () => {
  it('government defaults: ₹20,000 is exactly ₹150.00 / ₹650.00 under round-up', () => {
    expect(calc(20000)).toEqual({
      eligible: true,
      employee: '150.00',
      employer: '650.00',
      wages: '20000.00',
      exempt: false,
    });
  });

  it('rounds a fraction UP to the next rupee', () => {
    // 0.75% of 20,001 = 150.0075 → 151; 3.25% = 650.0325 → 651
    const r = calc(20001);
    expect(r.employee).toBe('151.00');
    expect(r.employer).toBe('651.00');
  });

  it('nearest rounds half up and a lower fraction down', () => {
    expect(calc(21000, { rounding: 'nearest' })).toMatchObject({
      employee: '158.00', // 157.50
      employer: '683.00', // 682.50
    });
    expect(calc(20001, { rounding: 'nearest' }).employee).toBe('150.00');
  });

  it('none keeps the paise', () => {
    expect(calc(21000, { rounding: 'none' })).toMatchObject({
      employee: '157.50',
      employer: '682.50',
    });
    expect(calc(20001, { rounding: 'none' }).employee).toBe('150.01');
  });

  it('the ceiling is inclusive: ₹21,000 covered, ₹21,000.01 not', () => {
    expect(calc(21000).eligible).toBe(true);
    const over = calc(21000.01);
    expect(over).toMatchObject({
      eligible: false,
      employee: '0.00',
      employer: '0.00',
    });
  });

  it('a raised ceiling (owner edit) covers a higher wage', () => {
    const r = calc(29000, { wageCeiling: '30000.00' });
    expect(r.eligible).toBe(true);
    expect(r.employee).toBe('218.00'); // 217.5 up
  });

  it('eligibility follows the CONTRACT wage, the share follows the EARNED wage', () => {
    // contract 25,000 earned only 10,000 (unpaid days) → still not covered
    expect(calc(10000, {}, { eligibilityWage: 25000 }).eligible).toBe(false);
    // contract 20,000, a bonus lifts the earned wage to 25,000 → still
    // covered, computed on 25,000 (187.5 → 188)
    const r = calc(25000, {}, { eligibilityWage: 20000 });
    expect(r.eligible).toBe(true);
    expect(r.employee).toBe('188.00');
  });

  it('daily-wage exemption waives only the employee share', () => {
    // 5,000 over 30 days = ₹166.67/day ≤ ₹176
    const r = calc(5000);
    expect(r.exempt).toBe(true);
    expect(r.employee).toBe('0.00');
    expect(r.employer).toBe('163.00'); // 162.5 up
  });

  it('exemption boundary: exactly 176 × days is exempt, one paisa over is not', () => {
    expect(calc(5280).exempt).toBe(true);
    expect(calc(5280.01).exempt).toBe(false);
  });

  it('exemption scales with paid days', () => {
    expect(calc(2640, {}, { paidDays: 15 }).exempt).toBe(true);
    expect(calc(2641, {}, { paidDays: 15 }).exempt).toBe(false);
  });

  it('owner-edited exemption of 0 never exempts', () => {
    expect(calc(100, { dailyWageExemption: '0.00' }).exempt).toBe(false);
  });

  it('zero / negative wage or zero paid days: eligible but nothing to deduct', () => {
    for (const r of [calc(0), calc(-500), calc(20000, {}, { paidDays: 0 })]) {
      expect(r).toMatchObject({
        eligible: true,
        employee: '0.00',
        employer: '0.00',
        wages: '0.00',
        exempt: false,
      });
    }
  });

  it('owner-edited rates drive the figures (1% / 4%)', () => {
    const r = calc(10000, { employeeRate: '1.0000', employerRate: '4.0000' });
    expect(r.employee).toBe('100.00');
    expect(r.employer).toBe('400.00');
  });

  it('a 0% rate gives zero for that side, never NaN', () => {
    const r = calc(20000, { employeeRate: '0.0000' });
    expect(r.employee).toBe('0.00');
    expect(r.employer).toBe('650.00');
  });

  it('a four-decimal rate keeps its precision (0.7525%)', () => {
    // 20,000 × 0.7525% = 150.50 → up 151
    expect(calc(20000, { employeeRate: '0.7525' }).employee).toBe('151.00');
    expect(
      calc(20000, { employeeRate: '0.7525', rounding: 'none' }).employee,
    ).toBe('150.50');
  });
});
