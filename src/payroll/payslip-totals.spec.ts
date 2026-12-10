import { payslipTotals } from './run-math';

/** The money the owner approves and locks: the run summary's totals are the
 *  sum of the payslips that run created — nothing recomputed. */
describe('payslipTotals — the run summary money', () => {
  const slip = (gross: string, deductions: string, net: string) => ({
    gross_earnings: gross,
    total_deductions: deductions,
    net_wages: net,
  });

  it('sums the payslips the run created, as 2 dp money text', () => {
    expect(
      payslipTotals([
        slip('20000.00', '2000.00', '18000.00'),
        slip('30000.50', '3000.25', '27000.25'),
      ]),
    ).toEqual({
      netPay: '45000.25',
      grossEarnings: '50000.50',
      totalDeductions: '5000.25',
    });
  });

  it('one employee: the totals are that payslip, not an average', () => {
    expect(payslipTotals([slip('24230.77', '3230.77', '21000.00')])).toEqual({
      netPay: '21000.00',
      grossEarnings: '24230.77',
      totalDeductions: '3230.77',
    });
  });

  it('an all-skipped run reports 0.00 — it paid nothing, which is a fact, not an unknown', () => {
    expect(payslipTotals([])).toEqual({
      netPay: '0.00',
      grossEarnings: '0.00',
      totalDeductions: '0.00',
    });
  });

  it('rounds once at the end: repeated paise never drift', () => {
    // 10000.01 × 3 in floats is not exactly 30000.03.
    const rows = Array.from({ length: 3 }, () =>
      slip('10000.01', '0.00', '10000.01'),
    );
    expect(payslipTotals(rows).netPay).toBe('30000.03');
    expect(payslipTotals(rows).grossEarnings).toBe('30000.03');
  });

  it('keeps the month self-consistent: netPay = gross − deductions', () => {
    const totals = payslipTotals([
      slip('12345.67', '1234.56', '11111.11'),
      slip('0.00', '0.00', '0.00'),
      slip('99999.99', '19999.99', '80000.00'),
    ]);
    expect(Number(totals.grossEarnings) - Number(totals.totalDeductions)).toBe(
      Number(totals.netPay),
    );
  });

  it('never turns money text into a float on the wire', () => {
    const totals = payslipTotals([slip('100.00', '0.50', '99.50')]);
    for (const value of Object.values(totals)) {
      expect(typeof value).toBe('string');
      expect(value).toMatch(/^\d+\.\d{2}$/);
    }
  });
});
