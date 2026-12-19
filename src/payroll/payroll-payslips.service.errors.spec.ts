import { ErrorCode } from '../common/enums/error-code.enum';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import {
  PAYSLIP_COLUMNS,
  PayrollPayslipsService,
} from './payroll-payslips.service';

/**
 * PayrollPayslipsService validation and failure branches: malformed months
 * are refused before any read, failed DB reads are 500s, and the /me gate
 * answers each miss (not runnable / not locked / no slip) with its own
 * plain-English 404, using the matching noun for payslip vs payslip PDF.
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

type Result = { data: unknown; error: unknown };

function setup(handlers: Record<string, Result>) {
  const queries: string[] = [];
  const from = jest.fn((table: string) => {
    let cols = '';
    let single = false;
    let hasIn = false;
    const keyOf = () =>
      `${table}|${cols}|${single ? 'single' : 'list'}|${hasIn ? 'in' : ''}`;
    const run = (): Result => {
      const key = keyOf();
      queries.push(key);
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
    qb['insert'] = jest.fn(() => {
      throw new Error('insert not expected in these paths');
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
  return { service, from, queries, monthStatus };
}

const locksKey = 'payroll_month_locks|month|list|';
const slipsListKey = `payroll_payslips|${PAYSLIP_COLUMNS}|list|`;
const slipsListInKey = `payroll_payslips|${PAYSLIP_COLUMNS}|list|in`;
const slipsSingleKey = `payroll_payslips|${PAYSLIP_COLUMNS}|single|`;

async function errorOf(run: () => Promise<unknown>) {
  const err = await run().catch((e: unknown) => e);
  const body = (err as { getResponse?: () => unknown })?.getResponse?.() ?? {};
  return {
    status: (err as { status?: number }).status ?? 0,
    body: body as Record<string, unknown>,
  };
}

describe('PayrollPayslipsService — validation and failures', () => {
  it('adminList refuses a malformed month before reading anything', async () => {
    const { service, from } = setup({});
    await expect(service.adminList(user, '2026-13')).rejects.toMatchObject({
      status: 422,
      response: { error_code: ErrorCode.VALIDATION_ERROR },
    });
    expect(from).not.toHaveBeenCalled();
  });

  it('adminList turns a failed payslip read into a 500', async () => {
    const { service } = setup({
      [slipsListKey]: { data: null, error: { message: 'down' } },
    });
    const { status, body } = await errorOf(() =>
      service.adminList(user, MONTH),
    );
    expect(status).toBe(500);
    expect(body['message']).toBe('Failed to load the payslips');
  });

  it('ownHistory turns a failed month-lock read into a 500', async () => {
    const { service } = setup({
      [locksKey]: { data: null, error: { message: 'down' } },
    });
    const { status, body } = await errorOf(() => service.ownHistory(user));
    expect(status).toBe(500);
    expect(body['message']).toBe('Failed to load your payslips');
  });

  it('ownHistory answers an empty list when no month is locked, without reading payslips', async () => {
    const { service, queries } = setup({
      [locksKey]: { data: [], error: null },
    });
    await expect(service.ownHistory(user)).resolves.toEqual([]);
    expect(queries).toEqual([locksKey]);
  });

  it('ownHistory turns a failed payslip read into a 500', async () => {
    const { service } = setup({
      [locksKey]: { data: [{ month: MONTH }], error: null },
      [slipsListInKey]: { data: null, error: { message: 'down' } },
    });
    const { status, body } = await errorOf(() => service.ownHistory(user));
    expect(status).toBe(500);
    expect(body['message']).toBe('Failed to load your payslips');
  });

  it('ownPayslip refuses a malformed month before any month status or read', async () => {
    const { service, monthStatus, from } = setup({});
    await expect(service.ownPayslip(user, '2026-1')).rejects.toMatchObject({
      status: 422,
    });
    expect(monthStatus.monthStatus).not.toHaveBeenCalled();
    expect(from).not.toHaveBeenCalled();
  });

  it('ownPayslip answers the not-run 404 when the month is not runnable', async () => {
    const { service, monthStatus, from } = setup({});
    monthStatus.monthStatus.mockResolvedValue({
      notRunnableReason: 'too early',
      locked: false,
    });
    const { status, body } = await errorOf(() =>
      service.ownPayslip(user, MONTH),
    );
    expect(status).toBe(404);
    expect(body['message']).toBe(
      "Payroll for October 2026 hasn't been run for your company yet",
    );
    expect(from).not.toHaveBeenCalled();
  });

  it('ownPayslip answers the not-locked 404 naming the month', async () => {
    const { service, monthStatus } = setup({});
    monthStatus.monthStatus.mockResolvedValue({
      notRunnableReason: null,
      locked: false,
    });
    const { status, body } = await errorOf(() =>
      service.ownPayslip(user, MONTH),
    );
    expect(status).toBe(404);
    expect(body['message']).toBe(
      "Your October 2026 payslip isn't available yet — it will appear once payroll locks the month",
    );
  });

  it('requestPdfOwn uses the payslip PDF noun and refuses a malformed month', async () => {
    const { service, monthStatus } = setup({});
    await expect(service.requestPdfOwn(user, 'bad')).rejects.toMatchObject({
      status: 422,
    });
    expect(monthStatus.monthStatus).not.toHaveBeenCalled();
    monthStatus.monthStatus.mockResolvedValue({
      notRunnableReason: null,
      locked: false,
    });
    const { body } = await errorOf(() => service.requestPdfOwn(user, MONTH));
    expect(body['message']).toContain('October 2026 payslip PDF');
  });

  it('ownPayslip turns a failed payslip read into a 500', async () => {
    const { service, monthStatus } = setup({
      [slipsSingleKey]: { data: null, error: { message: 'down' } },
    });
    monthStatus.monthStatus.mockResolvedValue({
      notRunnableReason: null,
      locked: true,
    });
    const { status, body } = await errorOf(() =>
      service.ownPayslip(user, MONTH),
    );
    expect(status).toBe(500);
    expect(body['message']).toBe('Failed to load your payslip');
  });

  it('ownPayslip answers 404 when the locked month has no slip for the caller', async () => {
    const { service, monthStatus } = setup({
      [slipsSingleKey]: { data: null, error: null },
    });
    monthStatus.monthStatus.mockResolvedValue({
      notRunnableReason: null,
      locked: true,
    });
    const { status, body } = await errorOf(() =>
      service.ownPayslip(user, MONTH),
    );
    expect(status).toBe(404);
    expect(body['message']).toBe('There is no payslip for you in 2026-10');
  });
});
