import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { ErrorCode } from '../common/enums/error-code.enum';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';
import { PayrollRunService } from './payroll-run.service';
import type { PayrollRunEngineService } from './payroll-run-engine.service';
import type {
  PayrollMonthStatusService,
  SalaryMonthFacts,
} from './payroll-month-status.service';
import type { PayrollSettingsService } from './payroll-settings.service';
/** Run lifecycle failures, reclaim, approver names and lock flags. */
const user: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-1',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};
const factsOf = (patch: Partial<SalaryMonthFacts> = {}): SalaryMonthFacts => ({
  today: '2026-12-03',
  firstSalaryMonth: '2026-09',
  lockedMonths: new Set<string>(),
  salaryMonth: '2026-11',
  divisorConvention: 'fixed-26',
  ...patch,
});
const runRow = (patch: Record<string, unknown> = {}) => ({
  id: 'run-1',
  month: '2026-11',
  status: 'queued',
  summary: null as Record<string, unknown> | null,
  error_message: null,
  started_at: null,
  finished_at: null,
  created_at: '2026-12-03T00:00:00.000Z',
  approved_by: null,
  approved_at: null,
  ...patch,
});
interface Op {
  table: string;
  action: string;
  payload?: unknown;
  ops: unknown[][];
  terminal?: string;
}
type Outcome = { data: unknown; error: unknown };
function build(
  handler: (op: Op) => Outcome,
  engineReject = false,
  facts: SalaryMonthFacts = factsOf(),
) {
  const ops: Op[] = [];
  const from = jest.fn((table: string) => {
    const op: Op = { table, action: 'select', ops: [] };
    ops.push(op);
    const b: Record<string, jest.Mock> = {};
    for (const m of ['eq', 'in', 'order', 'limit'])
      b[m] = jest.fn((...args: unknown[]) => {
        op.ops.push([m, ...args]);
        return b;
      });
    b['select'] = jest.fn(() => b);
    for (const action of ['update', 'insert'])
      b[action] = jest.fn((payload: unknown) => {
        op.action = action;
        op.payload = payload;
        return b;
      });
    b['then'] = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
      Promise.resolve(handler(op)).then(res, rej);
    for (const terminal of ['maybeSingle', 'single'])
      b[terminal] = jest.fn(() =>
        Promise.resolve(handler({ ...op, terminal })),
      );
    return b;
  });
  const engine = {
    executeRun: engineReject
      ? jest.fn(() => Promise.reject(new Error('boom')))
      : jest.fn(() => Promise.resolve()),
  };
  const monthStatus = { facts: jest.fn(() => Promise.resolve(facts)) };
  const settings = {
    claimFirstSalaryMonth: jest.fn(() => Promise.resolve('2026-11')),
  };
  const service = new PayrollRunService(
    {
      createAdmin: () => ({ from }),
    } as unknown as SupabaseClientFactory,
    engine as unknown as PayrollRunEngineService,
    monthStatus as unknown as PayrollMonthStatusService,
    settings as unknown as PayrollSettingsService,
  );
  return { service, ops, engine };
}
const statusOf = (e: unknown) => (e as { getStatus(): number }).getStatus();
const responseOf = (e: unknown) =>
  (e as { getResponse(): unknown }).getResponse();
describe('PayrollRunService — enqueue failure and stale reclaim', () => {
  it('answers 500 when the existing-run read fails', async () => {
    const t = build((op) =>
      op.table === 'payroll_runs'
        ? { data: null, error: { message: 'boom' } }
        : { data: null, error: null },
    );
    const err = await t.service
      .enqueue(user, { month: '2026-11' })
      .catch((e) => e);
    expect(statusOf(err)).toBe(500);
    expect(responseOf(err)).toMatchObject({
      message: 'Failed to start the payroll run',
    });
  });
  it.each([
    ['running', { status: 'running', started_at: '2020-01-01T00:00:00.000Z' }],
    ['queued', { status: 'queued', created_at: '2020-01-01T00:00:00.000Z' }],
  ])('fails a stale %s run and enqueues a fresh one', async (_state, patch) => {
    const stale = runRow({ id: 'run-old', ...patch });
    const fresh = runRow({ id: 'run-new' });
    const t = build((op) => {
      if (op.terminal === 'single') return { data: fresh, error: null };
      if (op.terminal === 'maybeSingle') return { data: stale, error: null };
      return { data: null, error: null };
    });
    const result = await t.service.enqueue(user, { month: '2026-11' });
    expect(result.id).toBe('run-new');
    const update = t.ops.find((o) => o.action === 'update');
    expect(update?.payload).toMatchObject({
      status: 'failed',
      error_message:
        'the run executor stopped before finishing — re-run to retry',
    });
    expect(update?.ops).toEqual([
      ['eq', 'id', 'run-old'],
      ['eq', 'status', patch.status],
    ]);
    const insert = t.ops.find((o) => o.action === 'insert');
    expect(insert?.payload).toMatchObject({
      tenant_id: 'tenant-1',
      month: '2026-11',
      status: 'queued',
      initiated_by: 'admin-1',
    });
    expect(t.engine.executeRun).toHaveBeenCalledWith(
      'run-new',
      'tenant-1',
      '2026-11',
    );
  });
  it('returns a fresh running run as-is without reclaiming or inserting', async () => {
    const running = runRow({
      id: 'run-live',
      status: 'running',
      started_at: new Date().toISOString(),
    });
    const t = build((op) =>
      op.terminal === 'maybeSingle'
        ? { data: running, error: null }
        : { data: null, error: null },
    );
    await expect(
      t.service.enqueue(user, { month: '2026-11' }),
    ).resolves.toMatchObject({ id: 'run-live', status: 'running' });
    expect(t.ops.some((o) => o.action === 'insert')).toBe(false);
    expect(t.engine.executeRun).not.toHaveBeenCalled();
  });
  it.each([
    ['a non-unique insert error', { code: '500', message: 'boom' }, null],
    [
      'a duplicate race with no winner',
      { code: '23505', message: 'duplicate' },
      { data: null, error: null },
    ],
  ])('answers 500 on %s', async (_label, insertError, winnerOutcome) => {
    const t = build((op) => {
      if (op.action === 'insert') return { data: null, error: insertError };
      if (op.terminal === 'maybeSingle')
        return winnerOutcome ?? { data: null, error: null };
      return { data: null, error: null };
    });
    const err = await t.service
      .enqueue(user, { month: '2026-11' })
      .catch((e) => e);
    expect(statusOf(err)).toBe(500);
    expect(responseOf(err)).toMatchObject({
      error_code: ErrorCode.INTERNAL_SERVER_ERROR,
      message: 'Failed to start the payroll run',
    });
    expect(t.engine.executeRun).not.toHaveBeenCalled();
  });
  it('still answers the queued run when the background executor rejects', async () => {
    const inserted = runRow({ id: 'run-queued' });
    const t = build((op) => {
      if (op.action === 'insert') return { data: inserted, error: null };
      if (op.terminal === 'maybeSingle') return { data: null, error: null };
      return { data: null, error: null };
    }, true);
    await expect(
      t.service.enqueue(user, { month: '2026-11' }),
    ).resolves.toMatchObject({ id: 'run-queued', status: 'queued' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(t.engine.executeRun).toHaveBeenCalledTimes(1);
  });
});
describe('PayrollRunService — status and list reads', () => {
  it('answers 500 on a status read error and 404 when the run is missing', async () => {
    const failed = build(() => ({ data: null, error: { message: 'boom' } }));
    const err = await failed.service.status(user, 'run-1').catch((e) => e);
    expect(statusOf(err)).toBe(500);
    expect(responseOf(err)).toMatchObject({
      message: 'Failed to load the payroll run',
    });
    const missing = build(() => ({ data: null, error: null }));
    const notFound = await missing.service
      .status(user, 'run-1')
      .catch((e) => e);
    expect(statusOf(notFound)).toBe(404);
    expect(responseOf(notFound)).toMatchObject({
      error_code: ErrorCode.RESOURCE_NOT_FOUND,
    });
  });
  it('maps approver names, missing totals and the month-lock flag in status', async () => {
    const row = runRow({
      id: 'run-1',
      status: 'completed',
      summary: { month: '2026-11', employees: 1, payslips: 1 },
      approved_by: 'u-1',
      approved_at: '2026-11-30T00:00:00.000Z',
    });
    const t = build((op) => {
      if (op.table === 'payroll_runs') return { data: row, error: null };
      if (op.table === 'users')
        return { data: [{ id: 'u-1', name: '  Asha  ' }], error: null };
      if (op.table === 'payroll_month_locks')
        return { data: [{ month: '2026-11' }], error: null };
      throw new Error(`unexpected table ${op.table}`);
    });
    const view = await t.service.status(user, 'run-1');
    expect(view).toMatchObject({
      approvedBy: 'u-1',
      approvedByName: 'Asha',
      monthLocked: true,
    });
    expect(view.summary?.totals).toBeNull();
    const users = t.ops.find((o) => o.table === 'users');
    expect(users?.ops).toEqual([['in', 'id', ['u-1']]]);
  });
  it('keeps approvedByName null when the approver lookup fails', async () => {
    const row = runRow({ approved_by: 'u-1' });
    const t = build((op) => {
      if (op.table === 'payroll_runs') return { data: row, error: null };
      if (op.table === 'users')
        return { data: null, error: { message: 'boom' } };
      if (op.table === 'payroll_month_locks') return { data: [], error: null };
      throw new Error(`unexpected table ${op.table}`);
    });
    const view = await t.service.status(user, 'run-1');
    expect(view.approvedByName).toBeNull();
    expect(view.monthLocked).toBe(false);
  });
  it('answers 500 when the list read fails', async () => {
    const t = build(() => ({ data: null, error: { message: 'boom' } }));
    const err = await t.service.list(user).catch((e) => e);
    expect(statusOf(err)).toBe(500);
    expect(responseOf(err)).toMatchObject({
      message: 'Failed to load the payroll runs',
    });
  });
  it('lists runs with batched approver names, owner-copy fallback and lock flags', async () => {
    const rows = [
      runRow({
        id: 'run-a',
        approved_by: 'u-1',
        summary: { month: '2026-11', totals: { netPay: '1.00' } },
      }),
      runRow({ id: 'run-b', month: '2026-12', approved_by: 'u-2' }),
      runRow({ id: 'run-c', approved_by: null, month: '2026-12' }),
    ];
    const t = build((op) => {
      if (op.table === 'payroll_runs') return { data: rows, error: null };
      if (op.table === 'users')
        return {
          data: [
            { id: 'u-1', name: ' Asha ' },
            { id: 'u-2', name: ' ' },
          ],
          error: null,
        };
      if (op.table === 'payroll_month_locks')
        return { data: [{ month: '2026-11' }], error: null };
      throw new Error(`unexpected table ${op.table}`);
    });
    const views = await t.service.list(user);
    expect(views.map((v) => [v.id, v.approvedByName, v.monthLocked])).toEqual([
      ['run-a', 'Asha', true],
      ['run-b', 'the company owner', false],
      ['run-c', null, false],
    ]);
    const users = t.ops.find((o) => o.table === 'users');
    expect(users?.ops).toEqual([['in', 'id', ['u-1', 'u-2']]]);
    const locks = t.ops.find((o) => o.table === 'payroll_month_locks');
    expect(locks?.ops).toEqual([
      ['eq', 'tenant_id', 'tenant-1'],
      ['in', 'month', ['2026-11', '2026-12']],
    ]);
  });
});
