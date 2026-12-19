import {
  buildSalaryExport,
  deductionLabel,
  divisorWords,
  runFactsFrom,
  SKIP_LABELS,
  type ExportCell,
} from './salary-export';
import type { PayslipRow } from './dto/payroll-payslip.dto';

/**
 * Pure salary-export assembly boundaries: human labels for every deduction
 * source and divisor, tolerant jsonb handling (parsed or JSON text), unknown
 * values kept unknown instead of zero, leave-balance name/code fallback,
 * optional sheet omission and skip-label fallback.
 */
const baseSlip = (over: Partial<PayslipRow> = {}): PayslipRow =>
  ({
    id: 's1',
    slip_number: 'PS-1',
    employee_name: 'Ravi',
    divisor_convention: 'calendar',
    gross_earnings: '100.00',
    pf_employee: '0.00',
    pf_employer: '0.00',
    esi_employee: '0.00',
    esi_employer: '0.00',
    tds: '0.00',
    other_deductions: '0.00',
    total_deductions: '0.00',
    net_wages: '100.00',
    esi_exempt: false,
    cutoff_day: null,
    pay_date: null,
    payable_days: null,
    lop_days: null,
    paid_days: null,
    days_worked: null,
    esi_wages: null,
    earning_lines: [],
    deduction_lines: [],
    leave_balances: [],
    warnings: [],
    extras_note: null,
    ...over,
  }) as PayslipRow;

describe('divisorWords', () => {
  it.each([
    ['fixed-26', '26 days'],
    ['fixed-30', '30 days'],
    ['calendar', 'Actual days in the month'],
  ])('maps %s to its console wording', (value, words) => {
    expect(divisorWords(value)).toBe(words);
  });

  it('passes through an unknown value and reads null as empty', () => {
    expect(divisorWords('custom')).toBe('custom');
    expect(divisorWords(null)).toBe('');
  });
});

describe('deductionLabel', () => {
  it.each([
    ['pf_employee', 'Provident Fund (Employee)'],
    ['pf_employer', 'Provident Fund (Employer)'],
    ['esi_employee', 'ESI (Employee)'],
    ['esi_employer', 'ESI (Employer)'],
    ['tds', 'Tax Deducted at Source (TDS)'],
    ['head:Professional Tax', 'Professional Tax'],
  ])('labels the known source %s', (source, label) => {
    expect(deductionLabel(source)).toBe(label);
  });

  it('labels a dated recovery in months and keeps an undated one raw', () => {
    expect(deductionLabel('recovery:2026-10')).toBe(
      'Recovery of October 2026 advance',
    );
    expect(deductionLabel('recovery:advance')).toBe('recovery:advance');
  });

  it('labels an off-cycle recovery by its trailing description', () => {
    expect(deductionLabel('offcycle-recovery:abc-123:Advance clawback')).toBe(
      'Advance clawback',
    );
    expect(deductionLabel('offcycle-recovery:abc-123')).toBe(
      'Extra payment recovery',
    );
    expect(deductionLabel('offcycle-recovery')).toBe('offcycle-recovery');
  });

  it('passes an unfamiliar source through untouched', () => {
    expect(deductionLabel('misc')).toBe('misc');
    expect(deductionLabel('')).toBe('');
  });
});

describe('buildSalaryExport — pure assembly boundaries', () => {
  it('reads jsonb lines given as JSON text and ignores corrupt payloads', () => {
    const slip = baseSlip({
      earning_lines: '[{"name":"Basic","amount":"100.00"}]',
      deduction_lines: '[{"source":"head:PT","amount":"2.00"}]',
      leave_balances: 'not json',
      warnings: '["one","two"]',
      extras_note: { recoveredThisMonth: '5.00' },
    });
    const sheets = buildSalaryExport([slip], null, '2026-10');
    expect(sheets.find((s) => s.name === 'Earnings')?.rows[1]).toEqual([
      'PS-1',
      'Ravi',
      'Basic',
      100,
    ]);
    expect(sheets.find((s) => s.name === 'Deductions')?.rows[1]).toEqual([
      'PS-1',
      'Ravi',
      'PT',
      2,
      'head:PT',
    ]);
    // Leave balances sheet is omitted when no valid balance row was read.
    expect(sheets.find((s) => s.name === 'Leave Balances')).toBeUndefined();
    expect(sheets.find((s) => s.name === 'Salary Slips')?.rows[1][39]).toBe(
      'one; two',
    );
  });

  it('falls back to the leave type code when the name is blank or null', () => {
    const blankName = buildSalaryExport(
      [
        baseSlip({
          leave_balances: [
            {
              code: 'EL',
              name: '',
              accrued: 1,
              availed: 0,
              carryForward: 0,
              remaining: 1,
            },
          ],
        }),
      ],
      null,
      '2026-10',
    );
    expect(
      blankName.find((s) => s.name === 'Leave Balances')?.rows[1]?.[2],
    ).toBe('EL');
    const nullName = buildSalaryExport(
      [
        baseSlip({
          leave_balances: [
            {
              code: 'SL',
              name: null,
              accrued: '1.5',
              availed: '0',
              carryForward: '0',
              remaining: '1.5',
            },
          ],
        }),
      ],
      null,
      '2026-10',
    );
    expect(
      nullName.find((s) => s.name === 'Leave Balances')?.rows[1]?.[2],
    ).toBe('SL');
  });

  it('treats non-string numeric cells as unknown (booleans, blanks, NaN)', () => {
    const slip = baseSlip({
      gross_earnings: true as unknown as string,
      net_wages: '   ',
      cutoff_day: null,
      days_worked: Number.NaN as unknown as number,
    });
    const sheets = buildSalaryExport([slip], null, '2026-10');
    const summary = sheets.find((s) => s.name === 'Summary');
    expect(summary?.rows.find((r) => r[0] === 'Gross earnings')?.[1]).toBe(
      null,
    );
    expect(summary?.rows.find((r) => r[0] === 'Net wages')?.[1]).toBeNull();
    const slipRow = sheets.find((s) => s.name === 'Salary Slips')?.rows[1];
    expect(slipRow?.[20]).toBeNull();
    expect(slipRow?.[25]).toBeNull();
  });

  it('renders an unknown skip reason and keeps known skip labels', () => {
    const facts = runFactsFrom(
      {
        employees: 2,
        payslips: 1,
        skips: [
          { employee: 'A', reason: 'never_enrolled', detail: 'detail' },
          { employee: 'B', reason: 'new_reason', detail: 'detail 2' },
        ],
        warnings: ['w1', 7, null],
      },
      'start',
      'finish',
    );
    expect(facts.skips).toHaveLength(2);
    expect(facts.warnings).toEqual(['w1']);
    const sheets = buildSalaryExport([baseSlip()], facts, '2026-10');
    expect(sheets.find((s) => s.name === 'Not Included')?.rows).toEqual([
      ['Employee', 'Reason', 'Detail'],
      ['A', SKIP_LABELS['never_enrolled'], 'detail'],
      ['B', 'new_reason', 'detail 2'],
    ]);
  });

  it('reads skips and warnings from JSON text in the run summary', () => {
    const facts = runFactsFrom(
      {
        employees: '1',
        payslips: 1,
        skips: '[{"employee":"A","reason":"not_configured","detail":"d"}]',
        warnings: '["w"]',
      },
      null,
      null,
    );
    expect(facts.employees).toBe(1);
    expect(facts.skips).toEqual([
      { employee: 'A', reason: 'not_configured', detail: 'd' },
    ]);
    expect(facts.warnings).toEqual(['w']);
    const sheets = buildSalaryExport([baseSlip()], facts, '2026-10');
    expect(sheets.find((s) => s.name === 'Messages')?.rows).toEqual([
      ['Message'],
      ['w'],
    ]);
  });

  it('stringifies a numeric or boolean run-summary cell instead of blanking it', () => {
    const facts = runFactsFrom(
      {
        employees: '2',
        payslips: 2,
        skips: [{ employee: 42, reason: true, detail: null }],
        warnings: [],
      },
      null,
      null,
    );
    expect(facts.skips).toEqual([
      { employee: '42', reason: 'true', detail: '' },
    ]);
  });

  it('treats a non-object run summary as empty facts instead of throwing', () => {
    const facts = runFactsFrom(['not', 'a', 'record'], null, null);
    expect(facts).toEqual({
      startedAt: null,
      finishedAt: null,
      employees: null,
      payslips: null,
      skips: [],
      warnings: [],
    });
  });

  it('keeps summary totals as numbers and formats the Summary sheet', () => {
    const sheets = buildSalaryExport([baseSlip()], null, '2026-10');
    const summary = sheets.find((s) => s.name === 'Summary') as {
      rows: ExportCell[][];
    };
    expect(summary.rows.find((r) => r[0] === 'Gross earnings')?.[1]).toBe(100);
    expect(summary.rows.some((r) => r[0] === 'Run summary')).toBe(true);
  });
});
