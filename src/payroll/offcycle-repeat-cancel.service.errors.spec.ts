import { ErrorCode } from '../common/enums/error-code.enum';
import { PayrollOffCycleRepeatCancelService } from './offcycle-repeat-cancel.service';
import { adminUser, errorOf } from './offcycle-test-builder';

jest.mock('../members/write-guard', () => ({
  assertMayEditPay: jest.fn().mockResolvedValue(undefined),
  assertSubjectWritable: jest.fn().mockResolvedValue(undefined),
}));

/**
 * PayrollOffCycleRepeatCancelService failures: a failed group read is a 500;
 * a raced cancel (nothing staged left) answers 422 when the group still
 * exists and 404 when it is gone; a delete that removes fewer rows than
 * staged answers 404 without writing an audit row.
 */
const GROUP = '44444444-4444-4444-8444-444444444444';

function setup(opts: {
  preRead: { data: unknown; error: unknown };
  freshRows?: Array<Record<string, unknown>>;
  stillThereRows?: Array<{ ok: number }>;
  lockRows?: Array<{ month: string }>;
  runRows?: Array<{ month: string }>;
  deleteRows?: Array<{ id: string }>;
}) {
  const txQueries: string[] = [];
  const tx = {
    query: jest.fn((sql: string) => {
      txQueries.push(sql);
      const s = sql.trim().toLowerCase();
      if (s.startsWith('select pg_advisory_xact_lock')) {
        return Promise.resolve({ rows: [] });
      }
      if (s.includes('for update of l')) {
        return Promise.resolve({ rows: opts.freshRows ?? [] });
      }
      if (s.includes('select 1 as ok')) {
        return Promise.resolve({ rows: opts.stillThereRows ?? [] });
      }
      if (s.includes('from public.payroll_month_locks')) {
        return Promise.resolve({ rows: opts.lockRows ?? [] });
      }
      if (s.includes('from public.payroll_runs')) {
        return Promise.resolve({ rows: opts.runRows ?? [] });
      }
      if (s.startsWith('delete from public.payroll_off_cycle_lines')) {
        return Promise.resolve({ rows: opts.deleteRows ?? [] });
      }
      return Promise.reject(new Error(`unexpected SQL: ${sql}`));
    }),
  };
  const pg = {
    withTransaction: jest.fn((work: (c: unknown) => Promise<unknown>) =>
      work(tx),
    ),
  };
  const preChain: Record<string, unknown> = {};
  preChain['select'] = jest.fn(() => preChain);
  preChain['eq'] = jest.fn(() => preChain);
  preChain['then'] = (
    resolve: (v: unknown) => unknown,
    reject: (e: unknown) => unknown,
  ) => Promise.resolve(opts.preRead).then(resolve, reject);
  const from = jest.fn((table: string) => {
    if (table !== 'payroll_off_cycle_lines') {
      throw new Error(`unexpected table ${table}`);
    }
    return preChain;
  });
  const factory = { createAdmin: jest.fn(() => ({ from })) };
  const service = new PayrollOffCycleRepeatCancelService(
    factory as never,
    pg as never,
  );
  return { service, txQueries };
}

const stagedLine = (over: Record<string, unknown> = {}) => ({
  id: 'l1',
  membership_id: 'm1',
  month: '2026-10',
  label: 'Loan EMI',
  amount: '-200.00',
  tag: 'bonus',
  status: 'staged',
  user_id: 'user-1',
  name: 'Asha',
  ...over,
});

describe('PayrollOffCycleRepeatCancelService — failure paths', () => {
  it('turns a failed group read into a 500 and opens no transaction', async () => {
    const { service, txQueries } = setup({
      preRead: { data: null, error: { message: 'down' } },
    });
    const { status, body } = await errorOf(() =>
      service.cancelGroup(adminUser, GROUP),
    );
    expect(status).toBe(500);
    expect(body['message']).toBe(
      'Failed to cancel the repeating extra payment',
    );
    expect(txQueries).toEqual([]);
  });

  it('a raced cancel with no staged rows left names the already-paid reason (422)', async () => {
    const { service } = setup({
      preRead: {
        data: [{ month: '2026-10', status: 'staged' }],
        error: null,
      },
      freshRows: [],
      stillThereRows: [{ ok: 1 }],
    });
    const { status, body } = await errorOf(() =>
      service.cancelGroup(adminUser, GROUP),
    );
    expect(status).toBe(422);
    expect(body['error_code']).toBe(ErrorCode.VALIDATION_ERROR);
    expect(body['message']).toBe(
      'Nothing is left to cancel: every month of this repeat is already on a payslip.',
    );
  });

  it('a group that disappeared before the locked re-read answers 404', async () => {
    const { service } = setup({
      preRead: {
        data: [{ month: '2026-10', status: 'staged' }],
        error: null,
      },
      freshRows: [],
      stillThereRows: [],
    });
    const { status, body } = await errorOf(() =>
      service.cancelGroup(adminUser, GROUP),
    );
    expect(status).toBe(404);
    expect(body['error_code']).toBe(ErrorCode.RESOURCE_NOT_FOUND);
    expect(body['message']).toBe(
      'This repeating extra payment no longer exists',
    );
  });

  it('a delete that removes fewer rows than staged answers 404 and writes no audit', async () => {
    const { service, txQueries } = setup({
      preRead: {
        data: [{ month: '2026-10', status: 'staged' }],
        error: null,
      },
      freshRows: [stagedLine()],
      deleteRows: [],
    });
    const { status, body } = await errorOf(() =>
      service.cancelGroup(adminUser, GROUP),
    );
    expect(status).toBe(404);
    expect(body['message']).toBe(
      'This repeating extra payment no longer exists',
    );
    expect(txQueries.some((sql) => sql.includes('audit_log'))).toBe(false);
  });
});
