import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';
import { PayrollRunService } from './payroll-run.service';
import type { PayrollRunEngineService } from './payroll-run-engine.service';
import type { PayrollMonthStatusService } from './payroll-month-status.service';
import type { PayrollSettingsService } from './payroll-settings.service';

/** The run list says which runs sit in a locked month (Salary History chip). */
const user: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-1',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const run = (id: string, month: string) => ({
  id,
  month,
  status: 'completed',
  summary: null as Record<string, unknown> | null,
  error_message: null,
  started_at: null,
  finished_at: null,
  created_at: '2026-12-05T00:00:00.000Z',
  approved_by: null,
  approved_at: null,
});

function build(
  runs: Array<ReturnType<typeof run>>,
  locks: Array<{ month: string }>,
  locksError: { message: string } | null = null,
) {
  const reads: Array<{ table: string; in: unknown[][]; eq: unknown[][] }> = [];
  const admin = {
    from: jest.fn((table: string) => {
      const read = { table, in: [] as unknown[][], eq: [] as unknown[][] };
      reads.push(read);
      const b: Record<string, unknown> = {};
      for (const m of ['select', 'order', 'limit']) {
        b[m] = jest.fn(() => b);
      }
      b['eq'] = jest.fn((...args: unknown[]) => {
        read.eq.push(args);
        return b;
      });
      b['maybeSingle'] = jest.fn(() =>
        Promise.resolve({ data: runs[0] ?? null, error: null }),
      );
      b['in'] = jest.fn((...args: unknown[]) => {
        read.in.push(args);
        return b;
      });
      b['then'] = (resolve: (v: unknown) => unknown) =>
        resolve(
          table === 'payroll_month_locks'
            ? { data: locksError ? null : locks, error: locksError }
            : { data: runs, error: null },
        );
      return b;
    }),
  };
  const factory = {
    createAdmin: jest.fn(() => admin),
  } as unknown as jest.Mocked<SupabaseClientFactory>;
  const service = new PayrollRunService(
    factory,
    {} as unknown as PayrollRunEngineService,
    {} as unknown as PayrollMonthStatusService,
    {} as unknown as PayrollSettingsService,
  );
  return { service, reads };
}

describe('PayrollRunService.list — monthLocked', () => {
  it('flags every run of a locked month and none of an unlocked one', async () => {
    const t = build(
      [run('a', '2026-11'), run('b', '2026-11'), run('c', '2026-12')],
      [{ month: '2026-11' }],
    );
    const views = await t.service.list(user);
    expect(views.map((v) => [v.id, v.monthLocked])).toEqual([
      ['a', true],
      ['b', true],
      ['c', false],
    ]);
  });

  it('asks the locks table once, for the distinct months only', async () => {
    const t = build([run('a', '2026-11'), run('b', '2026-11')], []);
    await t.service.list(user);
    const lockReads = t.reads.filter((r) => r.table === 'payroll_month_locks');
    expect(lockReads).toHaveLength(1);
    expect(lockReads[0].in).toEqual([['month', ['2026-11']]]);
    expect(lockReads[0].eq).toEqual([['tenant_id', 'tenant-1']]);
  });

  it('reads no locks and answers an empty list when there are no runs', async () => {
    const t = build([], []);
    expect(await t.service.list(user)).toEqual([]);
    expect(t.reads.some((r) => r.table === 'payroll_month_locks')).toBe(false);
  });

  it('fails the list rather than showing a run as unlocked when the locks read fails', async () => {
    const t = build([run('a', '2026-11')], [], { message: 'boom' });
    await expect(t.service.list(user)).rejects.toBeDefined();
  });
});

describe('PayrollRunService.status — monthLocked', () => {
  it('says a run in a locked month is locked, scoped to the tenant', async () => {
    const t = build([run('a', '2026-11')], [{ month: '2026-11' }]);
    expect((await t.service.status(user, 'a')).monthLocked).toBe(true);
    const lockRead = t.reads.find((r) => r.table === 'payroll_month_locks');
    expect(lockRead?.eq).toEqual([['tenant_id', 'tenant-1']]);
    expect(lockRead?.in).toEqual([['month', ['2026-11']]]);
  });

  it('says a run in an open month is not locked', async () => {
    const t = build([run('a', '2026-12')], [{ month: '2026-11' }]);
    expect((await t.service.status(user, 'a')).monthLocked).toBe(false);
  });

  it('fails when the locks read fails', async () => {
    const t = build([run('a', '2026-11')], [], { message: 'boom' });
    await expect(t.service.status(user, 'a')).rejects.toBeDefined();
  });
});

/** The owner approves and locks real money: the run the console reads must
 *  carry the month's totals, and an in-flight run must carry none. */
describe('PayrollRunService.list — the money the owner is approving', () => {
  const totals = {
    netPay: '245300.00',
    grossEarnings: '289150.00',
    totalDeductions: '43850.00',
  };
  const completed = {
    ...run('a', '2026-11'),
    summary: {
      month: '2026-11',
      employees: 19,
      payslips: 19,
      totals,
      skips: [],
      warnings: [],
      offCycle: { staged: 0, applied: 0, orphaned: [] },
      recovery: {
        outstandingBefore: '0.00',
        outstandingAfter: '0.00',
        raisedThisRun: '0.00',
      },
      divisor: 'fixed-26',
    },
  };

  it('hands the completed run’s totals to the console untouched', async () => {
    const t = build([completed], []);
    const [view] = await t.service.list(user);
    expect(view.summary?.totals).toEqual(totals);
  });

  it('an in-flight run has no summary yet, so no totals to show', async () => {
    const t = build(
      [{ ...run('a', '2026-11'), status: 'running', summary: null }],
      [],
    );
    const [view] = await t.service.list(user);
    expect(view.status).toBe('running');
    expect(view.summary).toBeNull();
  });

  it('an all-skipped run shows 0.00 totals — a completed run that paid nothing', async () => {
    const t = build(
      [
        {
          ...run('a', '2026-11'),
          summary: {
            ...completed.summary,
            employees: 4,
            payslips: 0,
            totals: {
              netPay: '0.00',
              grossEarnings: '0.00',
              totalDeductions: '0.00',
            },
          },
        },
      ],
      [],
    );
    const [view] = await t.service.list(user);
    expect(view.summary?.totals).toEqual({
      netPay: '0.00',
      grossEarnings: '0.00',
      totalDeductions: '0.00',
    });
  });
});
