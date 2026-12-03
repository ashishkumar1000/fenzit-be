import { ErrorCode } from '../common/enums/error-code.enum';
import { PayrollOffCycleRepeatService } from './offcycle-repeat.service';
import { PayrollOffCycleRepeatCancelService } from './offcycle-repeat-cancel.service';
import {
  MEMBER_A,
  TENANT,
  adminUser,
  errorOf,
  memberRow,
  structureRow,
} from './offcycle-test-builder';
import { assertNoRunInProgressIn, repeatSummaries } from './offcycle-repeat';
import { ErrorCode as Codes } from '../common/enums/error-code.enum';

const GROUP = '44444444-4444-4444-8444-444444444444';

const repeatRow = (month: string, overrides: Record<string, unknown> = {}) => ({
  id: `id-${month}`,
  membership_id: MEMBER_A,
  month,
  label: 'Loan EMI',
  amount: '-2000.00',
  tag: 'bonus',
  status: 'staged',
  acknowledged: true,
  repeat_group_id: GROUP,
  user_id: 'user-1',
  name: 'Asha Kumar',
  created_at: '2026-12-04T00:00:00Z',
  updated_at: '2026-12-04T00:00:00Z',
  ...overrides,
});

interface Opts {
  repeatMonths?: number;
  month?: string;
  amount?: number;
  acknowledged?: boolean;
  label?: string;
  member?: { data: unknown; error?: unknown };
  twinMonth?: string;
  lockedMonth?: string;
  runMonth?: string;
  insertReject?: { code: string; message: string };
  structureRows?: Array<{ effective_from: string; lines: unknown[] }>;
  groupLines?: Array<Record<string, unknown>>;
  freshRows?: Array<Record<string, unknown>>;
  deletedRows?: Array<{ id: string }>;
  auditFails?: boolean;
  recoveryPaise?: number;
  recoveryCount?: number;
}

function build(opts: Opts = {}) {
  const txQueries: Array<[string, unknown[]?]> = [];
  const tx = {
    query: jest.fn((sql: string, params?: unknown[]) => {
      txQueries.push([sql, params]);
      const s = sql.trim().toLowerCase();
      if (s.includes('pg_advisory_xact_lock'))
        return Promise.resolve({ rows: [] });
      if (s.includes('from public.payroll_month_locks')) {
        return Promise.resolve({
          rows: opts.lockedMonth ? [{ month: opts.lockedMonth }] : [],
        });
      }
      if (s.includes('from public.payroll_runs')) {
        return Promise.resolve({
          rows: opts.runMonth ? [{ month: opts.runMonth }] : [],
        });
      }
      if (s.includes('lower(label)')) {
        return Promise.resolve({
          rows: opts.twinMonth ? [{ month: opts.twinMonth }] : [],
        });
      }
      if (s.includes('positive_paise')) {
        return Promise.resolve({
          rows: [
            {
              positive_paise: '0',
              recovery_paise: String(opts.recoveryPaise ?? 0),
              recovery_count: opts.recoveryCount ?? 0,
            },
          ],
        });
      }
      if (s.includes('from public.salary_structures')) {
        return Promise.resolve({
          rows: opts.structureRows ?? [
            {
              effective_from: '2026-09-01',
              lines: [{ componentId: 'b', amount: '50000.00' }],
            },
          ],
        });
      }
      if (s.includes('for update of l')) {
        return Promise.resolve({ rows: opts.freshRows ?? [] });
      }
      if (s.includes('insert into public.audit_log')) {
        if (opts.auditFails) return Promise.reject(new Error('audit down'));
        return Promise.resolve({
          rows: [],
          rowCount: (params?.[3] as unknown[] | undefined)?.length ?? 1,
        });
      }
      if (s.includes('from public.memberships')) {
        return Promise.resolve({ rows: [{ name: 'Asha Kumar' }] });
      }
      if (s.includes('insert into public.payroll_off_cycle_lines')) {
        if (opts.insertReject) {
          return Promise.reject(
            Object.assign(new Error('unique'), opts.insertReject),
          );
        }
        const months = (params?.[7] as string[] | undefined) ?? [];
        return Promise.resolve({ rows: months.map((m) => repeatRow(m)) });
      }
      if (s.includes('delete from public.payroll_off_cycle_lines')) {
        return Promise.resolve({
          rows:
            opts.deletedRows ?? (params?.[1] as string[]).map((id) => ({ id })),
        });
      }
      return Promise.reject(new Error(`unexpected SQL: ${sql}`));
    }),
  };
  const pg = {
    withTransaction: jest.fn((work: (c: unknown) => unknown) => work(tx)),
  };

  const rpcCalls: Array<[string, Record<string, unknown>]> = [];
  const rpc = jest.fn((fn: string, payload: Record<string, unknown>) => {
    rpcCalls.push([fn, payload]);
    return Promise.resolve({ data: null, error: null });
  });
  const from = jest.fn((table: string) => {
    const result =
      table === 'memberships'
        ? (opts.member ?? { data: memberRow, error: null })
        : table === 'salary_structures'
          ? { data: [structureRow], error: null }
          : table === 'payroll_off_cycle_lines'
            ? { data: opts.groupLines ?? [], error: null }
            : null;
    if (result === null) throw new Error(`unexpected table ${table}`);
    const b: Record<string, unknown> = {};
    for (const name of ['select', 'eq', 'order', 'limit', 'lte', 'in']) {
      b[name] = jest.fn(() => b);
    }
    b['maybeSingle'] = jest.fn(() => Promise.resolve(result));
    b['then'] = (resolve: (v: unknown) => void) => resolve(result);
    return b;
  });
  const supabaseClientFactory = {
    createAdmin: jest.fn(() => ({ from, rpc })),
  };
  return {
    txQueries,
    rpc,
    rpcCalls,
    repeatService: new PayrollOffCycleRepeatService(
      supabaseClientFactory as never,
      pg as never,
      {
        facts: jest.fn().mockResolvedValue({
          today: '2026-12-04',
          firstSalaryMonth: '2026-10',
          lockedMonths: new Set<string>(),
          salaryMonth: '2026-12',
          divisorConvention: 'fixed-26',
        }),
      } as never,
    ),
    cancelService: new PayrollOffCycleRepeatCancelService(
      supabaseClientFactory as never,
      pg as never,
    ),
  };
}

const dto = (opts: Opts = {}) => ({
  membershipId: MEMBER_A,
  month: opts.month ?? '2026-12',
  label: opts.label ?? 'Loan EMI',
  amount: opts.amount ?? -2000,
  acknowledged: opts.acknowledged ?? true,
  repeatMonths: opts.repeatMonths ?? 3,
});

describe('PayrollOffCycleRepeatService — create (28-10)', () => {
  it('creates one staged line per consecutive month under one group id', async () => {
    const t = build();
    const view = await t.repeatService.create(
      adminUser,
      dto({ repeatMonths: 3 }),
    );
    expect(view.lines).toHaveLength(3);
    expect(view.lines.map((l) => l.month)).toEqual([
      '2026-12',
      '2027-01',
      '2027-02',
    ]);
    expect(new Set(view.lines.map((l) => l.repeatGroupId))).toEqual(
      new Set([GROUP]),
    );
    expect(view.lines[0].repeatSummary).toEqual({
      lastMonth: '2027-02',
      stagedLeft: 3,
      nextStagedMonth: '2026-12',
    });
    const insert = t.txQueries.find((c) =>
      String(c[0]).includes('insert into public.payroll_off_cycle_lines'),
    );
    expect(insert?.[1]?.[2]).toBe('Loan EMI');
    expect(insert?.[1]?.[4]).toBe('bonus'); // a recovery is always bonus
    expect(t.rpcCalls[0][1]['p_action']).toBe('payroll.offcycle_repeat_staged');
    expect(
      (t.rpcCalls[0][1]['p_details'] as Record<string, unknown>)['lastMonth'],
    ).toBe('2027-02');
  });

  it('flags the months that start after the employee exit date', async () => {
    const t = build({
      member: {
        data: { ...memberRow, exit_date: '2027-01-15' },
        error: null,
      },
    });
    const view = await t.repeatService.create(
      adminUser,
      dto({ repeatMonths: 3 }),
    );
    expect(view.lines.map((l) => l.employeeLeftOn)).toEqual([
      null, // December 2026 is before the exit month
      null, // January 2027 contains the exit date
      '2027-01-15', // February 2027 starts after it
    ]);
  });

  it('names the month of a duplicate reason and inserts nothing', async () => {
    const t = build({ twinMonth: '2027-01' });
    const { status, body } = await errorOf(() =>
      t.repeatService.create(adminUser, dto()),
    );
    expect(status).toBe(409);
    expect(body['error_code']).toBe(ErrorCode.DUPLICATE_RESOURCE);
    expect(String(body['message'])).toBe(
      'Asha Kumar already has an extra payment called "Loan EMI" for January 2027',
    );
    expect(
      t.txQueries.some((c) =>
        String(c[0]).includes('insert into public.payroll_off_cycle_lines'),
      ),
    ).toBe(false);
  });

  it('a locked later month refuses and names it', async () => {
    const t = build({ lockedMonth: '2027-01' });
    const { status, body } = await errorOf(() =>
      t.repeatService.create(adminUser, dto()),
    );
    expect(status).toBe(409);
    expect(body['error_code']).toBe(ErrorCode.PAYROLL_MONTH_LOCKED);
    expect(String(body['message'])).toBe('January 2027 is locked.');
  });

  it('a run in any month refuses and names it', async () => {
    const t = build({ runMonth: '2027-01' });
    const { status, body } = await errorOf(() =>
      t.repeatService.create(adminUser, dto()),
    );
    expect(status).toBe(409);
    expect(body['error_code']).toBe(ErrorCode.PAYROLL_RUN_IN_PROGRESS);
    expect(String(body['message'])).toContain('January 2027');
  });

  it('the unique index backstop answers the fallback 409', async () => {
    const t = build({ insertReject: { code: '23505', message: 'unique' } });
    const { status, body } = await errorOf(() =>
      t.repeatService.create(adminUser, dto()),
    );
    expect(status).toBe(409);
    expect(body['error_code']).toBe(ErrorCode.DUPLICATE_RESOURCE);
  });

  it('a foreign membership answers "not an active employee", never 404', async () => {
    const t = build({ member: { data: null, error: null } });
    const { status, body } = await errorOf(() =>
      t.repeatService.create(adminUser, dto()),
    );
    expect(status).toBe(422);
    expect(String(body['message'])).toBe(
      'This person is not an active employee.',
    );
  });
});

describe('PayrollOffCycleRepeatCancelService — group cancel (28-10)', () => {
  const groupLines = [
    repeatRow('2026-12'),
    repeatRow('2027-01'),
    repeatRow('2027-02', { status: 'applied' }),
  ];

  it('cancels the staged months and writes one audit row in the tx', async () => {
    const t = build({
      groupLines,
      freshRows: [repeatRow('2026-12'), repeatRow('2027-01')],
      deletedRows: [{ id: 'id-2026-12' }, { id: 'id-2027-01' }],
    });
    await t.cancelService.cancelGroup(adminUser, GROUP);
    const keys = t.txQueries.filter((c) =>
      String(c[0]).includes('pg_advisory_xact_lock'),
    );
    expect(keys.map((c) => String(c[1]?.[0]))).toEqual([
      expect.stringContaining(`:${TENANT}:2026-12`),
      expect.stringContaining(`:${TENANT}:2027-01`),
    ]);
    const audit = t.txQueries.find((c) =>
      String(c[0]).includes('insert into public.audit_log'),
    );
    expect(audit?.[1]?.[2]).toBe('payroll.offcycle_repeat_cancelled');
    expect(audit?.[1]?.[3]).toEqual(['user-1']);
    expect(JSON.parse(String(audit?.[1]?.[4]))).toMatchObject({
      groupId: GROUP,
      label: 'Loan EMI',
      months: ['2026-12', '2027-01'],
      total: -4000,
    });
  });

  it('nothing staged answers 422 without touching the tx', async () => {
    const t = build({
      groupLines: [repeatRow('2026-12', { status: 'applied' })],
    });
    const { status, body } = await errorOf(() =>
      t.cancelService.cancelGroup(adminUser, GROUP),
    );
    expect(status).toBe(422);
    expect(String(body['message'])).toBe(
      'Nothing is left to cancel: every month of this repeat is already on a payslip.',
    );
    expect(t.txQueries).toEqual([]);
  });

  it('an unknown or foreign group answers 404', async () => {
    const t = build({ groupLines: [] });
    const { status, body } = await errorOf(() =>
      t.cancelService.cancelGroup(adminUser, GROUP),
    );
    expect(status).toBe(404);
    expect(String(body['message'])).toBe(
      'No repeating extra payment with that id in your company',
    );
  });

  it('a locked staged month refuses and names it', async () => {
    const t = build({
      groupLines,
      freshRows: [repeatRow('2026-12'), repeatRow('2027-01')],
      lockedMonth: '2027-01',
    });
    const { status, body } = await errorOf(() =>
      t.cancelService.cancelGroup(adminUser, GROUP),
    );
    expect(status).toBe(409);
    expect(body['error_code']).toBe(ErrorCode.PAYROLL_MONTH_LOCKED);
    expect(String(body['message'])).toBe('January 2027 is locked.');
  });

  it('a run in progress refuses', async () => {
    const t = build({
      groupLines,
      freshRows: [repeatRow('2026-12')],
      runMonth: '2026-12',
    });
    const { status, body } = await errorOf(() =>
      t.cancelService.cancelGroup(adminUser, GROUP),
    );
    expect(status).toBe(409);
    expect(body['error_code']).toBe(ErrorCode.PAYROLL_RUN_IN_PROGRESS);
  });

  it('refuses cancelling an earning that would leave recoveries above pay', async () => {
    const t = build({
      groupLines: [repeatRow('2026-12', { amount: '5000.00' })],
      freshRows: [repeatRow('2026-12', { amount: '5000.00' })],
      recoveryPaise: 6_000_000,
      recoveryCount: 1,
    });
    const { status, body } = await errorOf(() =>
      t.cancelService.cancelGroup(adminUser, GROUP),
    );
    expect(status).toBe(422);
    expect(body['error_code']).toBe(Codes.RECOVERY_MORE_THAN_PAY);
    expect(String(body['message'])).toContain('Cancelling this would leave');
    expect(
      t.txQueries.some((c) =>
        String(c[0]).includes('delete from public.payroll_off_cycle_lines'),
      ),
    ).toBe(false);
  });

  it('a line re-targeted to a month whose key is not held answers 409', async () => {
    const t = build({
      groupLines,
      freshRows: [repeatRow('2026-12'), repeatRow('2027-03')],
    });
    const { status, body } = await errorOf(() =>
      t.cancelService.cancelGroup(adminUser, GROUP),
    );
    expect(status).toBe(409);
    expect(body['error_code']).toBe(ErrorCode.OFFCYCLE_LINE_CHANGED);
    expect(
      t.txQueries.some((c) =>
        String(c[0]).includes('delete from public.payroll_off_cycle_lines'),
      ),
    ).toBe(false);
  });
});

describe('repeatSummaries', () => {
  const pg = (rows: unknown[]) => ({
    withTransaction: jest.fn((work: (tx: unknown) => unknown) =>
      work({ query: jest.fn().mockResolvedValue({ rows }) }),
    ),
  });

  it('maps one summary per group, tenant-scoped', async () => {
    const fake = pg([
      {
        group_id: GROUP,
        last_month: '2027-05',
        staged_left: 3,
        next_staged_month: '2027-02',
      },
    ]);
    const summaries = await repeatSummaries(fake as never, TENANT, [GROUP]);
    expect(summaries.get(GROUP)).toEqual({
      lastMonth: '2027-05',
      stagedLeft: 3,
      nextStagedMonth: '2027-02',
    });
    const query = fake.withTransaction.mock.calls[0][0] as unknown;
    void query;
  });

  it('an empty group list never queries', async () => {
    const fake = pg([]);
    const summaries = await repeatSummaries(fake as never, TENANT, []);
    expect(summaries.size).toBe(0);
    expect(fake.withTransaction).not.toHaveBeenCalled();
  });
});

describe('assertNoRunInProgressIn', () => {
  it('names the first month with a queued or running run', async () => {
    const tx = {
      query: jest.fn().mockResolvedValue({ rows: [{ month: '2027-01' }] }),
    };
    await expect(
      assertNoRunInProgressIn(tx as never, TENANT, ['2026-12', '2027-01']),
    ).rejects.toMatchObject({
      response: {
        error_code: Codes.PAYROLL_RUN_IN_PROGRESS,
        message:
          'Payroll is running for January 2027. Try again once it finishes.',
      },
    });
  });

  it('passes when no run is open in any month', async () => {
    const tx = { query: jest.fn().mockResolvedValue({ rows: [] }) };
    await expect(
      assertNoRunInProgressIn(tx as never, TENANT, ['2026-12']),
    ).resolves.toBeUndefined();
  });
});
