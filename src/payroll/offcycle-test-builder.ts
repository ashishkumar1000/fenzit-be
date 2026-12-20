import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';
import { PayrollMonthStatusService } from './payroll-month-status.service';

/**
 * The shared stand-in for the off-cycle tests: a fake Supabase client, a
 * fake pg pool whose transaction dispatches on SQL, and the month-status
 * stubs. Not a `.spec.ts` file, so jest never runs it. Each spec builds its
 * own service from the returned fakes.
 */

export const TENANT = '11111111-1111-4111-8111-111111111111';
export const MEMBER_A = '22222222-2222-4222-8222-222222222221';
export const MEMBER_B = '22222222-2222-4222-8222-222222222222';
export const LINE_ID = '33333333-3333-4333-8333-333333333331';

export const adminUser: RequestUser = {
  userId: 'owner-uuid',
  tenantId: TENANT,
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'mock-jwt',
};

export const memberRow = {
  id: MEMBER_A,
  user_id: 'user-1',
  is_owner: false,
  status: 'active',
  join_date: '2026-01-01',
  exit_date: null,
  users: { name: 'Asha Kumar' },
};

export const structureRow = { effective_from: '2026-09-01' };

export const lineRow = (overrides: Record<string, unknown> = {}) => ({
  id: LINE_ID,
  membership_id: MEMBER_A,
  month: '2026-10',
  label: 'Festival bonus',
  amount: '5000.00',
  tag: 'bonus',
  status: 'staged',
  acknowledged: false,
  repeat_group_id: null,
  created_at: '2026-11-18T10:00:00.000Z',
  updated_at: '2026-11-18T10:00:00.000Z',
  ...overrides,
});

export const errorOf = async (run: () => Promise<unknown>) => {
  const err = await run().catch((e: unknown) => e);
  const body = (err as { getResponse?: () => unknown })?.getResponse?.() ?? {};
  const status = (err as { status?: number }).status ?? 0;
  return { status, body: body as Record<string, unknown> };
};

export type WorldOpts = {
  member?: { data: unknown; error?: unknown };
  structure?: { data: unknown; error?: unknown };
  line?: { data: unknown; error?: unknown };
  list?: { data: unknown; error?: unknown };
  firstPayrollMonth?: string | null;
  notRunnableReason?: string | null;
  lockRows?: Array<{ month: string }>;
  factsLockedMonths?: string[];
  salaryMonth?: string;
  runRows?: Array<{ id: string }>;
  runMonths?: string[];
  positivePaise?: number;
  recoveryPaise?: number;
  recoveryCount?: number;
  structureRows?: Array<{ effective_from: string; lines: unknown[] }>;
  freshAmount?: string;
  freshAcknowledged?: boolean;
  freshTag?: string;
  freshLabel?: string;
  sourceEmployeeActive?: boolean;
  freshStatus?: string;
  freshMonth?: string;
  freshMembership?: string;
  freshUserId?: string;
  freshName?: string;
  freshRepeatGroupId?: string | null;
  payslips?: { data: unknown; error?: unknown };
  summaryRows?: Array<{
    group_id: string;
    last_month: string;
    staged_left: number;
    next_staged_month: string | null;
  }>;
  insertReject?: { code: string; message: string };
  insertRows?: Array<Record<string, unknown>>;
  deleteRows?: Array<Record<string, unknown>>;
  today?: string;
};

export function buildWorld(opts: WorldOpts = {}) {
  const txQueries: Array<[string, unknown[]?]> = [];
  const tx = {
    query: jest.fn((sql: string, params?: unknown[]) => {
      txQueries.push([sql, params]);
      const s = sql.trim().toLowerCase();
      if (s.includes('pg_advisory_xact_lock')) {
        return Promise.resolve({ rows: [] });
      }
      if (s.startsWith('select') && s.includes('(now() at time zone')) {
        return Promise.resolve({
          rows: [{ today: opts.today ?? '2026-11-18' }],
        });
      }
      if (s.includes('from public.payroll_month_locks')) {
        return Promise.resolve({
          rows: (opts.lockRows ?? []).filter((r) => r.month === params?.[1]),
        });
      }
      if (s.includes('from public.payroll_runs')) {
        const rows = opts.runRows ?? [];
        const month = params?.[1];
        return Promise.resolve({
          rows:
            opts.runMonths === undefined
              ? rows
              : rows.filter(() => opts.runMonths?.includes(String(month))),
        });
      }
      if (s.startsWith('select') && s.includes('positive_paise')) {
        return Promise.resolve({
          rows: [
            {
              positive_paise: String(opts.positivePaise ?? 0),
              recovery_paise: String(opts.recoveryPaise ?? 0),
              recovery_count: opts.recoveryCount ?? 0,
            },
          ],
        });
      }
      if (
        s.startsWith('select') &&
        s.includes('from public.salary_structures')
      ) {
        return Promise.resolve({
          rows: opts.structureRows ?? [
            {
              effective_from: '2026-09-01',
              lines: [{ componentId: 'basic', amount: '35000.00' }],
            },
          ],
        });
      }
      if (s.startsWith('select') && s.includes('from public.memberships')) {
        return Promise.resolve({
          rows:
            opts.sourceEmployeeActive === false
              ? []
              : [{ id: MEMBER_A, name: 'Asha Kumar' }],
        });
      }
      if (
        s.startsWith('select') &&
        s.includes('from public.payroll_off_cycle_lines') &&
        s.includes('repeat_group_id = any')
      ) {
        return Promise.resolve({ rows: opts.summaryRows ?? [] });
      }
      if (
        s.startsWith('select') &&
        s.includes('from public.payroll_off_cycle_lines')
      ) {
        return Promise.resolve({
          rows:
            opts.freshStatus !== undefined
              ? [
                  {
                    id: LINE_ID,
                    status: opts.freshStatus,
                    month: opts.freshMonth ?? '2026-10',
                    membership_id: opts.freshMembership ?? MEMBER_A,
                    amount:
                      opts.freshAmount ??
                      (opts.line?.data as { amount?: string } | null)?.amount ??
                      '5000.00',
                    acknowledged: opts.freshAcknowledged ?? false,
                    tag: opts.freshTag ?? 'bonus',
                    label:
                      opts.freshLabel ??
                      (opts.line?.data as { label?: string } | null)?.label ??
                      'Festival bonus',
                    user_id: opts.freshUserId ?? 'user-1',
                    name: opts.freshName ?? 'Asha Kumar',
                    repeat_group_id: opts.freshRepeatGroupId ?? null,
                  },
                ]
              : [],
        });
      }
      if (s.startsWith('delete from public.payroll_off_cycle_lines')) {
        return Promise.resolve({
          rows: opts.deleteRows ?? [
            {
              id: LINE_ID,
              membership_id: MEMBER_A,
              month: '2026-10',
              label: 'Festival bonus',
              amount: '5000.00',
              tag: 'bonus',
              status: 'staged',
              repeat_group_id: null,
            },
          ],
        });
      }
      if (s.startsWith('insert into public.audit_log')) {
        return Promise.resolve({
          rows: [],
          rowCount: (params?.[3] as unknown[] | undefined)?.length ?? 1,
        });
      }
      if (s.startsWith('insert into public.payroll_off_cycle_lines')) {
        if (opts.insertReject) {
          return Promise.reject(
            Object.assign(new Error('unique race'), opts.insertReject),
          );
        }
        return Promise.resolve({
          rows: opts.insertRows ?? [{ ...lineRow(), acknowledged: false }],
        });
      }
      if (s.startsWith('update public.payroll_off_cycle_lines')) {
        if (opts.insertReject) {
          return Promise.reject(
            Object.assign(new Error('unique race'), opts.insertReject),
          );
        }
        return Promise.resolve({
          rows: opts.insertRows ?? [
            { ...lineRow(), month: '2026-11', label: 'Retargeted' },
          ],
        });
      }
      return Promise.reject(
        new Error(`unexpected SQL in the off-cycle tx: ${sql}`),
      );
    }),
  };
  const pg = {
    withTransaction: jest.fn((work: (c: unknown) => Promise<unknown>) =>
      work(tx),
    ),
  } as unknown as jest.Mocked<PgPoolFactory>;

  const rpcCalls: Array<[string, Record<string, unknown>]> = [];
  const rpc = jest.fn((fn: string, payload: Record<string, unknown>) => {
    rpcCalls.push([fn, payload]);
    return Promise.resolve({ data: null, error: null });
  });
  const eqCalls: Array<[string, unknown]> = [];
  const limitCalls: number[] = [];
  const from = jest.fn((table: string) => {
    const single = (result: { data: unknown; error?: unknown }) => {
      const b: Record<string, unknown> = {};
      for (const name of ['order', 'lte', 'in']) {
        b[name] = jest.fn(() => b);
      }
      b['limit'] = jest.fn((n: number) => {
        limitCalls.push(n);
        return b;
      });
      b['eq'] = jest.fn((col: string, val: unknown) => {
        eqCalls.push([col, val]);
        return b;
      });
      b['select'] = jest.fn(() => b);
      b['maybeSingle'] = jest.fn(() => Promise.resolve(result));
      b['then'] = (resolve: (v: unknown) => void) => resolve(result);
      return b;
    };
    if (table === 'memberships') {
      return single(opts.member ?? { data: memberRow, error: null });
    }
    if (table === 'salary_structures') {
      return single(opts.structure ?? { data: [structureRow], error: null });
    }
    if (table === 'payroll_off_cycle_lines') {
      return single(opts.line ?? opts.list ?? { data: null, error: null });
    }
    if (table === 'payroll_payslips') {
      return single(opts.payslips ?? { data: [], error: null });
    }
    throw new Error(`unexpected table ${table}`);
  });
  const supabaseClientFactory = {
    createAdmin: jest.fn(() => ({ from, rpc })),
  } as unknown as jest.Mocked<SupabaseClientFactory>;
  const monthStatusFn = jest.fn().mockResolvedValue({
    firstPayrollMonth:
      opts.firstPayrollMonth === undefined ? '2026-09' : opts.firstPayrollMonth,
    notRunnableReason:
      opts.notRunnableReason === undefined
        ? 'The first payroll month is 2026-09 — earlier months have no payroll history'
        : opts.notRunnableReason,
  });
  const factsFn = jest.fn().mockResolvedValue({
    today: opts.today ?? '2026-11-18',
    firstSalaryMonth: '2026-09',
    lockedMonths: new Set(opts.factsLockedMonths ?? []),
    salaryMonth: opts.salaryMonth ?? '2026-10',
    divisorConvention: 'fixed-26',
  });
  const monthStatus = {
    monthStatus: monthStatusFn,
    facts: factsFn,
  } as unknown as PayrollMonthStatusService;

  return {
    supabaseClientFactory,
    pg,
    monthStatus,
    monthStatusFn,
    factsFn,
    txQueries,
    rpc,
    rpcCalls,
    from,
    tx,
    eqCalls,
    limitCalls,
  };
}

export type World = ReturnType<typeof buildWorld>;

export const createDto = (overrides: Record<string, unknown> = {}) => ({
  membershipId: MEMBER_A,
  month: '2026-10',
  label: 'Festival bonus',
  amount: 5000,
  ...overrides,
});
