import type { Content } from 'pdfmake/interfaces';
import { buildPayslipDocument } from './payslip.template';
import type { PayslipSnapshot } from './payslip.data';
import { gray } from '../templates/brand-kit/brand-theme';

jest.mock('../templates/brand-kit/brand-assets', () => ({
  logoDataUri: 'data:image/png;base64,MOCKLOGO',
  FONT_SEMIBOLD: 'Inter-SemiBold',
}));

function fixture(): PayslipSnapshot {
  return {
    id: '00000000-0000-4000-8000-0000000000f1',
    run_id: 'run-uuid',
    membership_id: 'member-uuid',
    salary_period: '2026-10',
    slip_number: 'PS-001',
    employee_name: 'Asha Nair',
    employee_code: 'EMP-001',
    father_name: 'Raman Nair',
    mother_name: 'Devi Nair',
    spouse_name: null,
    designation: 'Technician',
    department: 'Service',
    pan: 'ABCDE1234F',
    uan_number: '101010101010',
    bank_account_number: '1234567890',
    ifsc_code: 'HDFC0000123',
    bank_name: 'HDFC Bank',
    date_of_joining: '2025-04-01',
    establishment_name: 'Fenzit Services Pvt Ltd',
    establishment_address: '12 MG Road, Bengaluru 560001',
    wage_period_start: '2026-10-01',
    wage_period_end: '2026-10-31',
    divisor_convention: 'calendar',
    cutoff_day: 25,
    pay_date: 5,
    issued_on: '2026-11-03',
    payable_days: 30,
    lop_days: 1,
    paid_days: 29,
    days_worked: 29,
    gross_earnings: 10000,
    pf_employee: 780,
    pf_employer: 780,
    esi_employee: 140,
    esi_employer: 606,
    tds: 500,
    other_deductions: 350,
    total_deductions: 1770,
    net_wages: 8230,
    earning_lines: [
      { name: 'Basic', amount: 6000 },
      { name: 'HRA', amount: 4000 },
    ],
    deduction_lines: [
      { source: 'pf_employee', amount: 780 },
      { source: 'esi_employee', amount: 140 },
    ],
    leave_balances: [],
  };
}

function collectLayouts(
  node: unknown,
  out: Array<Record<string, (...args: unknown[]) => unknown>> = [],
) {
  if (node == null) return out;
  if (Array.isArray(node)) {
    for (const child of node) collectLayouts(child, out);
    return out;
  }
  if (typeof node === 'object') {
    const record = node as Record<string, unknown>;
    if (record['layout'] && typeof record['layout'] === 'object') {
      out.push(
        record['layout'] as Record<string, (...args: unknown[]) => unknown>,
      );
    }
    for (const value of Object.values(record)) {
      if (typeof value === 'object') collectLayouts(value, out);
    }
  }
  return out;
}

describe('payslip.template — table layout callbacks', () => {
  it('draws the key/value table with hairline horizontal rules and compact padding', () => {
    const layouts = collectLayouts(buildPayslipDocument(fixture()).content);
    const kv = layouts.find(
      (layout) =>
        typeof layout['hLineStyle'] === 'function' &&
        layout['hLineStyle']() !== null,
    )!;

    expect(kv['hLineStyle']()).toEqual({ color: gray[200], lineWidth: 0.5 });
    expect(kv['vLineStyle']()).toBeNull();
    expect(kv['paddingLeft']()).toBe(0);
    expect(kv['paddingRight']()).toBe(6);
    expect(kv['paddingTop']()).toBe(3);
    expect(kv['paddingBottom']()).toBe(3);
  });

  it('draws the net-wages strip without rules and with wider padding', () => {
    const layouts = collectLayouts(buildPayslipDocument(fixture()).content);
    const net = layouts.find(
      (layout) =>
        typeof layout['paddingTop'] === 'function' &&
        layout['paddingTop']() === 7,
    )!;

    expect(net['hLineStyle']()).toBeNull();
    expect(net['vLineStyle']()).toBeNull();
    expect(net['paddingLeft']()).toBe(8);
    expect(net['paddingRight']()).toBe(8);
    expect(net['paddingBottom']()).toBe(7);
  });
});
