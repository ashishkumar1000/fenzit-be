import { Test, TestingModule } from '@nestjs/testing';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { ErrorCode } from '../common/enums/error-code.enum';
import { Role } from '../common/enums/role.enum';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { PayslipRow } from './dto/payroll-payslip.dto';
import { buildSalaryExport, runFactsFrom } from './salary-export';
import { PayrollSalaryExportService } from './salary-export.service';

/**
 * The salary workbook (28-x): it is a copy of what the employees were given,
 * so the specs below pin the two rules that keep it trustworthy — nothing is
 * recomputed, and an unknown value is reported as unknown rather than as zero.
 * The service specs cover the three reasons a month can have no rows, because
 * "run payroll first" is the wrong advice in two of them.
 */

const TENANT = 'tenant-uuid';
const MONTH = '2026-11';

const ownerUser: RequestUser = {
  userId: 'owner-uuid',
  tenantId: TENANT,
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'mock-jwt',
};

/** A stored slip row; only the fields the export reads are filled. Money is
 *  written as the DB's text form on purpose (the export must accept both);
 *  the cast only buys that, the column names below are the real ones. */
function slip(overrides: Partial<PayslipRow> = {}): PayslipRow {
  return {
    id: 'slip-1',
    tenant_id: TENANT,
    membership_id: 'membership-1',
    user_id: 'user-1',
    run_id: 'run-1',
    salary_period: MONTH,
    slip_number: 'PS-2026-11-0001',
    employee_name: 'Ravi Kumar',
    employee_code: 'EMP-101',
    father_name: null,
    mother_name: null,
    spouse_name: null,
    designation: 'Driver',
    department: 'Operations',
    pan: 'ABCDE1234F',
    uan_number: '100000000001',
    bank_account_number: '123456789012',
    ifsc_code: 'HDFC0001234',
    bank_name: 'HDFC Bank',
    date_of_joining: '2024-04-01',
    issued_on: '2026-12-01',
    establishment_name: null,
    establishment_address: null,
    wage_period_start: '2026-11-01',
    wage_period_end: '2026-11-30',
    divisor_convention: 'calendar',
    cutoff_day: 25,
    pay_date: 7,
    payable_days: 30,
    lop_days: 0,
    paid_days: 30,
    days_worked: 30,
    gross_earnings: '30000.00',
    pf_employee: '1800.00',
    pf_employer: '1800.00',
    esi_employee: '0.00',
    esi_employer: '0.00',
    esi_wages: '30000.00',
    esi_exempt: false,
    tds: '0.00',
    other_deductions: '0.00',
    total_deductions: '1800.00',
    net_wages: '28200.00',
    earning_lines: [{ name: 'Basic', amount: '30000.00' }],
    deduction_lines: [{ source: 'pf_employee', amount: '1800.00' }],
    leave_balances: [],
    warnings: [],
    extras_note: null,
    ...overrides,
  } as PayslipRow;
}

/** Header index, so the specs name a column instead of counting cells. */
function column(sheets: ReturnType<typeof buildSalaryExport>, header: string) {
  const sheet = sheets.find((s) => s.name === 'Salary Slips');
  if (sheet === undefined) throw new Error('no Salary Slips sheet');
  const index = sheet.rows[0].indexOf(header);
  if (index < 0) throw new Error(`no ${header} column`);
  return { sheet, index };
}

describe('buildSalaryExport — the stored snapshot, column for column', () => {
  it('writes the Date of Issue and the ESI wages the run stored', () => {
    const sheets = buildSalaryExport([slip()], null, MONTH);
    const issued = column(sheets, 'Date of Issue');
    const wages = column(sheets, 'ESI Wages');
    const row = issued.sheet.rows[1];
    expect(row[issued.index]).toBe('2026-12-01');
    // Money cells are numbers; the workbook's number format renders 2 dp.
    expect(row[wages.index]).toBe(30000);
  });

  it('marks an ESI-exempt employee without inventing a contribution', () => {
    const sheets = buildSalaryExport(
      [slip({ esi_employee: '0.00', esi_exempt: true })],
      null,
      MONTH,
    );
    const exempt = column(sheets, 'ESI Exempt');
    expect(exempt.sheet.rows[1][exempt.index]).toBe('Yes');
  });

  it('writes each slip’s own warnings into its row', () => {
    // The per-slip warnings (no UAN, LOP flags) exist nowhere else in the
    // file — a blank cell here silently loses the explanation.
    const sheets = buildSalaryExport(
      [
        slip({
          warnings: [
            'no UAN on the employment record — PF is not deducted',
            'half day on 12 Nov was counted as 0.5',
          ],
        }),
      ],
      null,
      MONTH,
    );
    const warnings = column(sheets, 'Warnings');
    expect(warnings.sheet.rows[1][warnings.index]).toBe(
      'no UAN on the employment record — PF is not deducted; half day on 12 Nov was counted as 0.5',
    );
  });

  it('reads the break-up and deduction lines the slip stored', () => {
    // The two sheet rows come from the stored jsonb, never from a recomputed
    // total — and a wrong column name here would print an empty sheet.
    const sheets = buildSalaryExport([slip()], null, MONTH);
    const earnings = sheets.find((s) => s.name === 'Earnings');
    const deductions = sheets.find((s) => s.name === 'Deductions');
    expect(earnings?.rows[1]).toEqual([
      'PS-2026-11-0001',
      'Ravi Kumar',
      'Basic',
      30000,
    ]);
    expect(deductions?.rows[1]).toEqual([
      'PS-2026-11-0001',
      'Ravi Kumar',
      'Provident Fund (Employee)',
      1800,
      'pf_employee',
    ]);
  });

  it('leaves the run facts blank when there is no run row, never zero', () => {
    const sheets = buildSalaryExport([slip()], null, MONTH);
    const summary = sheets.find((s) => s.name === 'Summary');
    const rowOf = (label: string) =>
      summary?.rows.find((row) => row[0] === label)?.[1];
    expect(rowOf('Employees in the run')).toBe('');
    expect(rowOf('Employees not included')).toBe('');
    expect(rowOf('Messages')).toBe('');
    // The slips are still counted: that is a fact the file has.
    expect(rowOf('Salary slips')).toBe(1);
  });

  it('reports an unknown money cell as unknown, not as a smaller total', () => {
    const sheets = buildSalaryExport(
      [slip(), slip({ id: 'slip-2', net_wages: '' })],
      null,
      MONTH,
    );
    const summary = sheets.find((s) => s.name === 'Summary');
    expect(summary?.rows.find((row) => row[0] === 'Net wages')?.[1]).toBeNull();
  });
});

describe('runFactsFrom — the run summary as the sheet reads it', () => {
  it('keeps the skip reasons and messages the run stored', () => {
    const facts = runFactsFrom(
      {
        employees: 3,
        payslips: 2,
        skips: [
          {
            employee: 'Chitra D',
            reason: 'never_enrolled',
            detail: 'no attendance enrolment',
          },
        ],
        warnings: ['PF account number missing for one employee'],
      },
      '2026-11-30T10:00:00Z',
      '2026-11-30T10:01:00Z',
    );
    expect(facts.employees).toBe(3);
    expect(facts.payslips).toBe(2);
    expect(facts.skips).toEqual([
      {
        employee: 'Chitra D',
        reason: 'never_enrolled',
        detail: 'no attendance enrolment',
      },
    ]);
    expect(facts.warnings).toHaveLength(1);
  });

  it('reads a warnings payload the driver hands over as JSON text', () => {
    // jsonb arrives parsed or as text depending on the driver; both must reach
    // the pay file — same tolerance the skips get.
    const facts = runFactsFrom(
      { employees: 1, payslips: 1, skips: [], warnings: '["one"]' },
      null,
      null,
    );
    expect(facts.warnings).toEqual(['one']);
  });
});

describe('PayrollSalaryExportService — why a month has no rows', () => {
  let service: PayrollSalaryExportService;
  let factory: { createAdmin: jest.Mock };

  beforeEach(async () => {
    factory = { createAdmin: jest.fn() };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PayrollSalaryExportService,
        { provide: SupabaseClientFactory, useValue: factory },
      ],
    }).compile();
    service = module.get(PayrollSalaryExportService);
  });

  /** The two reads `build` runs: payslips (paged, with a count) and the
   *  month's latest completed run. */
  function mockAdmin(opts: {
    slipRows: unknown[];
    count: number;
    summary: unknown;
  }) {
    const payslipChain = {
      select: jest.fn(() => payslipChain),
      eq: jest.fn(() => payslipChain),
      order: jest.fn(() => payslipChain),
      range: jest.fn(() =>
        Promise.resolve({
          data: opts.slipRows,
          error: null,
          count: opts.count,
        }),
      ),
    };
    const runChain = {
      select: jest.fn(() => runChain),
      eq: jest.fn(() => runChain),
      order: jest.fn(() => runChain),
      limit: jest.fn(() => runChain),
      maybeSingle: jest.fn(() =>
        Promise.resolve({
          data:
            opts.summary === null
              ? null
              : {
                  summary: opts.summary,
                  started_at: null,
                  finished_at: null,
                },
          error: null,
        }),
      ),
    };
    const from = jest.fn((table: string) =>
      table === 'payroll_payslips' ? payslipChain : runChain,
    );
    factory.createAdmin.mockReturnValue({ from });
    return { from };
  }

  function messageOf(error: unknown): string {
    return (error as { getResponse: () => { message: string } }).getResponse()
      .message;
  }

  it('says "run payroll first" only when no run happened', async () => {
    mockAdmin({ slipRows: [], count: 0, summary: null });
    await expect(service.build(ownerUser, MONTH)).rejects.toSatisfy(
      (error: unknown) => {
        expect(messageOf(error)).toContain('run payroll for 2026-11 first');
        expect(
          (error as { getResponse: () => { error_code: string } }).getResponse()
            .error_code,
        ).toBe(ErrorCode.RESOURCE_NOT_FOUND);
        return true;
      },
    );
  });

  it('points at the run when it left every employee out', async () => {
    mockAdmin({
      slipRows: [],
      count: 0,
      summary: { employees: 3, payslips: 0, skips: [], warnings: [] },
    });
    await expect(service.build(ownerUser, MONTH)).rejects.toSatisfy(
      (error: unknown) => {
        expect(messageOf(error)).toContain('left every employee out');
        return true;
      },
    );
  });

  it('names a run that finished with nobody to pay', async () => {
    mockAdmin({
      slipRows: [],
      count: 0,
      summary: { employees: 0, payslips: 0, skips: [], warnings: [] },
    });
    await expect(service.build(ownerUser, MONTH)).rejects.toSatisfy(
      (error: unknown) => {
        expect(messageOf(error)).toContain('no employees to pay');
        return true;
      },
    );
  });

  it('refuses to ship a partial month when the read came back short', async () => {
    // The Summary sheet claims the whole month, so a server row cap below our
    // page size must fail the download, never deliver a quietly short file.
    mockAdmin({ slipRows: [{}], count: 4, summary: null });
    await expect(service.build(ownerUser, MONTH)).rejects.toSatisfy(
      (error: unknown) => {
        expect(
          (error as { getResponse: () => { message: string } }).getResponse()
            .message,
        ).toBe('Failed to build the salary file');
        expect((error as { getStatus: () => number }).getStatus()).toBe(500);
        return true;
      },
    );
  });

  it('refuses a malformed month before reading anything', async () => {
    const { from } = mockAdmin({ slipRows: [], count: 0, summary: null });
    await expect(service.build(ownerUser, '2026-13')).rejects.toSatisfy(
      (error: unknown) => {
        expect(
          (error as { getResponse: () => { error_code: string } }).getResponse()
            .error_code,
        ).toBe(ErrorCode.VALIDATION_ERROR);
        return true;
      },
    );
    expect(from).not.toHaveBeenCalled();
  });
});
