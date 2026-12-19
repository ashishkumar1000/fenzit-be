import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import {
  PAYSLIP_COLUMNS,
  PayrollPayslipsService,
} from './payroll-payslips.service';

/**
 * PayrollPayslipsService view assembly: non-empty earning/deduction lines
 * map to numbers, every report_request status maps to its FE status, a
 * ready PDF presigns with the configured TTL (and degrades to ready without
 * a URL on presign failure), and failed report_requests/month-lock reads
 * are 500s.
 */
const TENANT = 'tenant-1';
const MONTH = '2026-10';
const user: RequestUser = {
  userId: 'employee-1',
  tenantId: TENANT,
  role: Role.TECHNICIAN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const slip = (id: string) => ({
  id,
  tenant_id: TENANT,
  membership_id: 'm1',
  user_id: 'employee-1',
  salary_period: MONTH,
  slip_number: `PS-${id}`,
  employee_name: 'Ravi',
  employee_code: 'E1',
  divisor_convention: 'calendar',
  payable_days: 30,
  lop_days: 0,
  paid_days: 30,
  gross_earnings: '100.00',
  pf_employee: '0.00',
  pf_employer: '0.00',
  esi_employee: '0.00',
  esi_employer: '0.00',
  tds: '0.00',
  other_deductions: '0.00',
  total_deductions: '0.00',
  net_wages: '100.00',
  earning_lines: [{ name: 'Basic', amount: '100.00' }],
  deduction_lines: [{ source: 'pf_employee', amount: '12.00' }],
  leave_balances: [],
  warnings: [],
  extras_note: null,
  created_at: '2026-11-01T00:00:00Z',
});

type Result = { data: unknown; error: unknown };

function setup(handlers: Record<string, Result>) {
  const from = jest.fn((table: string) => {
    let cols = '';
    let single = false;
    let hasIn = false;
    const keyOf = () =>
      `${table}|${cols}|${single ? 'single' : 'list'}|${hasIn ? 'in' : ''}`;
    const run = (): Result => {
      const key = keyOf();
      const h = handlers[key];
      if (h === undefined) throw new Error(`unexpected query ${key}`);
      return h;
    };
    const qb: Record<string, unknown> = {};
    qb['select'] = jest.fn((next: string) => {
      cols = next;
      return qb;
    });
    for (const m of ['eq', 'order', 'limit']) {
      qb[m] = jest.fn(() => qb);
    }
    qb['in'] = jest.fn(() => {
      hasIn = true;
      return qb;
    });
    qb['maybeSingle'] = jest.fn(() => {
      single = true;
      return Promise.resolve(run());
    });
    qb['then'] = (
      resolve: (v: unknown) => unknown,
      reject: (e: unknown) => unknown,
    ) => Promise.resolve().then(run).then(resolve, reject);
    return qb;
  });
  const storage = { presignReadUrl: jest.fn() };
  const config = { get: jest.fn() };
  const monthStatus = { monthStatus: jest.fn() };
  const factory = { createAdmin: jest.fn(() => ({ from })) };
  const service = new PayrollPayslipsService(
    factory as never,
    storage as never,
    config as never,
    monthStatus as never,
  );
  return { service, storage, config, monthStatus };
}

const slipsListKey = `payroll_payslips|${PAYSLIP_COLUMNS}|list|`;
const requestsKey =
  'report_requests|id, params, status, r2_key, created_at|list|in';
const withPdfLocksKey = 'payroll_month_locks|month, locked_at|list|in';

const request = (
  payslipId: string,
  status: string,
  r2Key: string | null = null,
) => ({
  id: `q-${payslipId}`,
  params: { payslipId },
  status,
  r2_key: r2Key,
  created_at: '2026-11-06T00:00:00Z',
});

async function errorOf(run: () => Promise<unknown>) {
  const err = await run().catch((e: unknown) => e);
  const body = (err as { getResponse?: () => unknown })?.getResponse?.() ?? {};
  return {
    status: (err as { status?: number }).status ?? 0,
    body: body as Record<string, unknown>,
  };
}

describe('PayrollPayslipsService — view mapping and PDF presign', () => {
  it('maps non-empty earning/deduction lines and every PDF status', async () => {
    const rows = ['r1', 'r2', 'r3', 'r4', 'r5'].map((id) => slip(id));
    const requests = [
      request('r1', 'queued'),
      request('r2', 'generating'),
      request('r3', 'failed'),
      request('r4', 'archived'),
      request('r5', 'ready', 'key-5'),
    ];
    const { service, storage, config } = setup({
      [slipsListKey]: { data: rows, error: null },
      [requestsKey]: { data: requests, error: null },
      [withPdfLocksKey]: { data: [], error: null },
    });
    storage.presignReadUrl.mockResolvedValue('https://signed.example/5');
    config.get.mockImplementation((key: string) =>
      key === 'REPORT_PRESIGN_TTL_SECONDS' ? 900 : undefined,
    );
    const views = await service.adminList(user, MONTH);
    expect(views.map((v) => v.pdf)).toEqual([
      { status: 'queued' },
      { status: 'running' },
      { status: 'failed' },
      { status: 'none' },
      { status: 'ready', url: 'https://signed.example/5' },
    ]);
    expect(views[0].earningLines).toEqual([{ name: 'Basic', amount: 100 }]);
    expect(views[0].deductionLines).toEqual([
      { source: 'pf_employee', amount: 12 },
    ]);
    expect(storage.presignReadUrl).toHaveBeenCalledWith('key-5', 900);
    expect(config.get).toHaveBeenCalledWith('REPORT_PRESIGN_TTL_SECONDS');
  });

  it('ownPayslip returns the mapped slip of a locked month with its PDF state', async () => {
    const row = slip('r1');
    const { service, monthStatus } = setup({
      [`payroll_payslips|${PAYSLIP_COLUMNS}|single|`]: {
        data: row,
        error: null,
      },
      [requestsKey]: { data: [request('r1', 'queued')], error: null },
      [withPdfLocksKey]: { data: [], error: null },
    });
    monthStatus.monthStatus.mockResolvedValue({
      notRunnableReason: null,
      locked: true,
    });
    const view = await service.ownPayslip(user, MONTH);
    expect(view.id).toBe('r1');
    expect(view.slipNumber).toBe('PS-r1');
    expect(view.pdf).toEqual({ status: 'queued' });
    expect(monthStatus.monthStatus).toHaveBeenCalledWith(user, MONTH);
  });

  it('a presign failure leaves the ready row without a URL', async () => {
    const { service, storage } = setup({
      [slipsListKey]: { data: [slip('r1')], error: null },
      [requestsKey]: {
        data: [request('r1', 'ready', 'key-1')],
        error: null,
      },
      [withPdfLocksKey]: { data: [], error: null },
    });
    storage.presignReadUrl.mockRejectedValue(new Error('r2 down'));
    const [view] = await service.adminList(user, MONTH);
    expect(view.pdf).toEqual({ status: 'ready' });
  });

  it('turns a failed report_requests read into a 500', async () => {
    const { service } = setup({
      [slipsListKey]: { data: [slip('r1')], error: null },
      [requestsKey]: { data: null, error: { message: 'down' } },
    });
    const { status, body } = await errorOf(() =>
      service.adminList(user, MONTH),
    );
    expect(status).toBe(500);
    expect(body['message']).toBe('Failed to load the payslips');
  });

  it('turns a failed month-lock read during view mapping into a 500', async () => {
    const { service } = setup({
      [slipsListKey]: { data: [slip('r1')], error: null },
      [requestsKey]: { data: [], error: null },
      [withPdfLocksKey]: { data: null, error: { message: 'down' } },
    });
    const { status, body } = await errorOf(() =>
      service.adminList(user, MONTH),
    );
    expect(status).toBe(500);
    expect(body['message']).toBe('Failed to load the payslips');
  });
});
