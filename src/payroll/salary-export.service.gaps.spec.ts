import { ErrorCode } from '../common/enums/error-code.enum';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { PayrollSalaryExportService } from './salary-export.service';

/**
 * PayrollSalaryExportService error and success paths not covered by the
 * no-rows specs: a payslip read failure, a run-facts read failure, and the
 * successful workbook response with its filename/bytes.
 */
const TENANT = 'tenant-1';
const user: RequestUser = {
  userId: 'admin-1',
  tenantId: TENANT,
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

function chain(
  result: () => { data: unknown; error: unknown; count?: number },
) {
  const b: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'order', 'range', 'limit']) {
    b[m] = jest.fn(() => b);
  }
  b['maybeSingle'] = jest.fn(() => Promise.resolve(result()));
  b['then'] = (
    resolve: (v: unknown) => unknown,
    reject: (e: unknown) => unknown,
  ) => Promise.resolve().then(result).then(resolve, reject);
  return b as Record<string, jest.Mock>;
}

function setup(opts: {
  slips?: { data: unknown; error: unknown; count?: number };
  run?: { data: unknown; error: unknown };
}) {
  const payslipChain = chain(
    () => opts.slips ?? { data: [], error: null, count: 0 },
  );
  const runChain = chain(() => opts.run ?? { data: null, error: null });
  const from = jest.fn((table: string) => {
    if (table === 'payroll_payslips') return payslipChain;
    if (table === 'payroll_runs') return runChain;
    throw new Error(`unexpected table ${table}`);
  });
  const factory = { createAdmin: jest.fn(() => ({ from })) };
  return {
    service: new PayrollSalaryExportService(factory as never),
    from,
    payslipChain,
    runChain,
  };
}

const slipRow = {
  id: 's1',
  tenant_id: TENANT,
  membership_id: 'm1',
  run_id: 'r1',
  salary_period: '2026-10',
  slip_number: 'PS-1',
  employee_name: 'Ravi',
  divisor_convention: 'calendar',
  gross_earnings: '100.00',
  pf_employee: '0.00',
  pf_employer: '0.00',
  esi_employee: '0.00',
  esi_employer: '0.00',
  esi_wages: '100.00',
  esi_exempt: false,
  tds: '0.00',
  other_deductions: '0.00',
  total_deductions: '0.00',
  net_wages: '100.00',
  earning_lines: [],
  deduction_lines: [],
  leave_balances: [],
  warnings: [],
  extras_note: null,
};

describe('PayrollSalaryExportService — failures and success', () => {
  it('turns a payslip read failure into a 500 without DB text', async () => {
    const { service } = setup({
      slips: { data: null, error: { message: 'payslips down' } },
    });
    await expect(service.build(user, '2026-10')).rejects.toMatchObject({
      status: 500,
      response: {
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to build the salary file',
      },
    });
  });

  it('turns a run-facts read failure into a 500', async () => {
    const { service } = setup({
      slips: { data: [slipRow], error: null, count: 1 },
      run: { data: null, error: { message: 'runs down' } },
    });
    await expect(service.build(user, '2026-10')).rejects.toMatchObject({
      status: 500,
      response: { message: 'Failed to build the salary file' },
    });
  });

  it('builds the xlsx workbook and names it salary-<month>.xlsx', async () => {
    const { service } = setup({
      slips: { data: [slipRow], error: null, count: 1 },
      run: {
        data: {
          summary: { employees: 1, payslips: 1, skips: [], warnings: [] },
          started_at: '2026-10-31T10:00:00Z',
          finished_at: '2026-10-31T10:01:00Z',
        },
        error: null,
      },
    });
    const out = await service.build(user, '2026-10');
    expect(out.filename).toBe('salary-2026-10.xlsx');
    expect(out.file.length).toBeGreaterThan(0);
    expect(out.file.subarray(0, 2).toString('latin1')).toBe('PK');
  });

  it('requires a tenant before any query', async () => {
    const { service, from } = setup({});
    await expect(
      service.build({ ...user, tenantId: null } as never, '2026-10'),
    ).rejects.toMatchObject({ status: 400 });
    expect(from).not.toHaveBeenCalled();
  });
});
