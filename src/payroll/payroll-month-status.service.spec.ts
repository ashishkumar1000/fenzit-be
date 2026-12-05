import { BadRequestException } from '@nestjs/common';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';
import { ErrorCode } from '../common/enums/error-code.enum';
import { PayrollMonthStatusService } from './payroll-month-status.service';
import type { PayrollClock } from './payroll-clock.service';
import type { PayrollSettingsService } from './payroll-settings.service';

/**
 * Story 28-3 — month status. `current` resolves to the salary month; the
 * refusal, the divisor of the last completed run and the reminder phase all
 * come from the same facts; the two loose-end counts ride every answer.
 */
const user: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-1',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

function chain(result: { data?: unknown; error?: unknown; rows?: unknown[] }) {
  const builder: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'in', 'order']) {
    builder[m] = jest.fn(() => builder);
  }
  builder['then'] = (resolve: (v: unknown) => void) => resolve(result);
  return builder;
}

function build(
  opts: {
    today?: string;
    firstSalaryMonth?: string | null;
    divisor?: 'fixed-26' | 'fixed-30' | 'calendar';
    lockedMonths?: string[];
    runs?: Array<{
      month: string;
      status?: string;
      approved_at?: string | null;
      approved_by?: string | null;
      summary: Record<string, unknown> | null;
    }>;
    locksError?: { message: string };
    runsError?: { message: string };
    pending?: number;
    staged?: number;
    /** Of `staged`, the ones created after the month's last completed run. */
    stagedLate?: number;
    stagedThrows?: boolean;
    missing?: number;
    countsError?: boolean;
    ownerId?: string;
  } = {},
) {
  const admin = {
    from: jest.fn((table: string) => {
      if (table === 'payroll_month_locks') {
        return chain(
          opts.locksError
            ? { data: null, error: opts.locksError }
            : {
                data: (opts.lockedMonths ?? []).map((month) => ({ month })),
                error: null,
              },
        );
      }
      if (table === 'payroll_runs') {
        return chain(
          opts.runsError
            ? { data: null, error: opts.runsError }
            : { data: opts.runs ?? [], error: null },
        );
      }
      if (table === 'users') {
        const b: Record<string, unknown> = {};
        for (const m of ['select', 'eq']) b[m] = jest.fn(() => b);
        b['maybeSingle'] = jest.fn(() =>
          Promise.resolve({ data: { name: 'Asha' }, error: null }),
        );
        return b;
      }
      throw new Error(`unexpected table ${table}`);
    }),
  };
  const factory = {
    createAdmin: jest.fn(() => admin),
  } as unknown as jest.Mocked<SupabaseClientFactory>;

  const tx = {
    query: jest.fn((sql: string) => {
      if (sql.includes('m.is_owner') && !sql.includes('not m.is_owner'))
        return {
          rows: [
            {
              user_id: opts.ownerId ?? 'owner-1',
              name: 'Owner',
              disabled: false,
            },
          ],
        };
      if (opts.stagedThrows && sql.includes('payroll_off_cycle_lines'))
        throw new Error('staged count down');
      if (opts.countsError) throw new Error('counts down');
      if (sql.includes('created_at >'))
        return { rows: [{ n: opts.stagedLate ?? 0 }] };
      if (sql.includes('payroll_off_cycle_lines'))
        return { rows: [{ n: opts.staged ?? 0 }] };
      if (sql.includes('leave_request_days'))
        return { rows: [{ n: opts.pending ?? 0 }] };
      if (sql.includes('attendance_records'))
        return { rows: [{ n: opts.missing ?? 0 }] };
      return { rows: [] };
    }),
  };
  const pg = {
    withTransaction: (work: (client: unknown) => Promise<unknown>) => work(tx),
  } as unknown as PgPoolFactory;

  const clock = {
    today: jest.fn(() => Promise.resolve(opts.today ?? '2026-12-03')),
  } as unknown as PayrollClock;
  const settings = {
    read: jest.fn(() =>
      Promise.resolve({
        divisorConvention: opts.divisor ?? 'fixed-26',
        firstSalaryMonth:
          'firstSalaryMonth' in opts ? opts.firstSalaryMonth : '2026-09',
        updatedAt: null,
      }),
    ),
  } as unknown as PayrollSettingsService;

  const service = new PayrollMonthStatusService(factory, pg, clock, settings);
  return { service, admin, tx };
}

describe('PayrollMonthStatusService (story 28-3)', () => {
  it('current resolves to the salary month, and runnableMonth is always it', async () => {
    const { service } = build({
      firstSalaryMonth: '2026-09',
      lockedMonths: ['2026-09'],
    });
    const status = await service.monthStatus(user, 'current');
    expect(status.month).toBe('2026-10');
    expect(status.runnableMonth).toBe('2026-10');
    expect(status.canRun).toBe(true);
    expect(status.runBlockedReason).toBeNull();
    // December, so an unlocked October is overdue.
    expect(status.reminderPhase).toBe('overdue');
    expect(status.cutoffDay).toBeNull();
    expect(status.payDate).toBeNull();
    expect(status.effectiveFrom).toBeNull();
  });

  it('refuses a month that is not YYYY-MM or current', async () => {
    const { service } = build();
    const err = await service
      .monthStatus(user, '2026-13')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    if (!(err instanceof BadRequestException)) throw new Error('expected 400');
    expect(err.getResponse()).toMatchObject({
      error_code: ErrorCode.VALIDATION_ERROR,
    });
  });

  it('lastRunDivisor comes from the month’s latest completed run', async () => {
    const { service } = build({
      firstSalaryMonth: '2026-09',
      lockedMonths: ['2026-09'],
      runs: [
        {
          month: '2026-10',
          status: 'completed',
          summary: { divisor: 'fixed-30' },
        },
        {
          month: '2026-10',
          status: 'completed',
          summary: { divisor: 'fixed-26' },
        },
      ],
    });
    // The query already orders newest first.
    await expect(service.monthStatus(user, '2026-10')).resolves.toMatchObject({
      lastRunDivisor: 'fixed-30',
    });
  });

  it('lastRunDivisor is null with no completed run, and for an unknown value', async () => {
    const none = build({
      firstSalaryMonth: '2026-09',
      lockedMonths: ['2026-09'],
    });
    await expect(
      none.service.monthStatus(user, '2026-10'),
    ).resolves.toMatchObject({ lastRunDivisor: null });
    const unknown = build({
      firstSalaryMonth: '2026-09',
      lockedMonths: ['2026-09'],
      runs: [
        {
          month: '2026-10',
          status: 'completed',
          summary: { divisor: 'fixed-27' },
        },
      ],
    });
    await expect(
      unknown.service.monthStatus(user, '2026-10'),
    ).resolves.toMatchObject({ lastRunDivisor: null });
  });

  it('a locked month cannot run, and says why in plain words', async () => {
    const { service } = build({
      firstSalaryMonth: '2026-09',
      lockedMonths: ['2026-09', '2026-10'],
    });
    const status = await service.monthStatus(user, '2026-10');
    expect(status.locked).toBe(true);
    expect(status.canRun).toBe(false);
    expect(status.runBlockedReason).toContain('October 2026 is locked');
  });

  it('an earlier month is paid outside Fenzit; a later one says to lock first', async () => {
    const { service } = build({
      firstSalaryMonth: '2026-09',
      lockedMonths: ['2026-09'],
    });
    await expect(service.monthStatus(user, '2026-08')).resolves.toMatchObject({
      canRun: false,
      runBlockedReason:
        'August 2026 was paid outside Fenzit — your first salary month is September 2026',
    });
    await expect(service.monthStatus(user, '2026-11')).resolves.toMatchObject({
      canRun: false,
      runBlockedReason: 'Lock October first',
    });
  });

  it('a later month before it ends says when it opens', async () => {
    const { service } = build({
      today: '2026-12-03',
      firstSalaryMonth: '2026-09',
      lockedMonths: ['2026-09', '2026-10', '2026-11'],
    });
    await expect(service.monthStatus(user, '2026-12')).resolves.toMatchObject({
      canRun: false,
      runBlockedReason: 'You can run December from 1 January',
    });
  });

  it('reminderPhase is null before the salary month ends', async () => {
    const { service } = build({
      today: '2026-11-30',
      firstSalaryMonth: '2026-10',
      lockedMonths: ['2026-10'],
    });
    await expect(service.monthStatus(user, 'current')).resolves.toMatchObject({
      reminderPhase: null,
    });
  });

  it('counts staged extra payments and blocks the lock once the month has run', async () => {
    const t = build({
      ownerId: 'admin-1',
      staged: 2,
      stagedLate: 2,
      runs: [
        {
          month: '2026-09',
          status: 'completed',
          summary: { divisor: 'fixed-26' },
        },
      ],
    });
    const view = await t.service.monthStatus(user, '2026-09');
    expect(view.stagedExtras).toEqual({ count: 2, notInLastRun: 2 });
    expect(view.canLock).toBe(false);
    expect(view.lockBlockedReason).toBe(
      '2 extra payments for September 2026 are not in the last run — run again, or cancel any for Employees who have left',
    );
    const count = t.tx.query.mock.calls.find((c) =>
      String(c[0]).includes('payroll_off_cycle_lines'),
    );
    expect(count?.[1]).toEqual(['tenant-1', '2026-09']);
  });

  it('counts only the staged lines added after the last completed run as "not in the last run"', async () => {
    const t = build({
      ownerId: 'admin-1',
      staged: 5,
      stagedLate: 1,
      runs: [
        {
          month: '2026-09',
          status: 'completed',
          summary: { divisor: 'fixed-26' },
        },
      ],
    });
    const view = await t.service.monthStatus(user, '2026-09');
    // 5 staged, 1 added after the run: the other 4 were skipped by it.
    expect(view.stagedExtras).toEqual({ count: 5, notInLastRun: 1 });
    expect(view.lockBlockedReason).toBe(
      '5 extra payments for September 2026 are not in the last run — run again, or cancel any for Employees who have left',
    );
  });

  it('never reports more "added after the run" than the staged total', async () => {
    const t = build({
      ownerId: 'admin-1',
      staged: 1,
      stagedLate: 3,
      runs: [
        {
          month: '2026-09',
          status: 'completed',
          summary: { divisor: 'fixed-26' },
        },
      ],
    });
    const view = await t.service.monthStatus(user, '2026-09');
    expect(view.stagedExtras).toEqual({ count: 1, notInLastRun: 1 });
  });

  it('before the first run the count is not "not in the last run" and the reason stays run-first', async () => {
    const t = build({ ownerId: 'admin-1', staged: 1 });
    const view = await t.service.monthStatus(user, '2026-09');
    expect(view.stagedExtras).toEqual({ count: 1, notInLastRun: 0 });
    expect(view.canLock).toBe(false);
    expect(String(view.lockBlockedReason)).toContain(
      'no completed payroll run',
    );
  });

  it('counts the month that was asked, not the salary month', async () => {
    const t = build({ staged: 4 });
    await t.service.monthStatus(user, '2026-08');
    const count = t.tx.query.mock.calls.find((c) =>
      String(c[0]).includes('payroll_off_cycle_lines'),
    );
    expect(count?.[1]).toEqual(['tenant-1', '2026-08']);
  });

  it('a locked month with a legacy staged line shows the count but stays locked', async () => {
    const t = build({
      ownerId: 'admin-1',
      lockedMonths: ['2026-09'],
      staged: 1,
    });
    const view = await t.service.monthStatus(user, '2026-09');
    expect(view.stagedExtras.count).toBe(1);
    expect(view.canLock).toBe(false);
    expect(String(view.lockBlockedReason)).toContain('locked');
  });

  it('a failed staged count fails the read closed', async () => {
    const t = build({ stagedThrows: true });
    await expect(t.service.monthStatus(user, '2026-09')).rejects.toMatchObject({
      status: 500,
    });
  });

  it('notRunnableReason: never run, before the first month, and null', async () => {
    const never = build({ firstSalaryMonth: null });
    await expect(
      never.service.monthStatus(user, '2026-11'),
    ).resolves.toMatchObject({
      firstPayrollMonth: null,
      notRunnableReason: 'No salary has been run in Fenzit yet',
    });
    const before = build({ firstSalaryMonth: '2026-11' });
    await expect(
      before.service.monthStatus(user, '2026-10'),
    ).resolves.toMatchObject({
      notRunnableReason:
        'October 2026 was paid outside Fenzit — the first salary month is November 2026',
    });
    const ok = build({ firstSalaryMonth: '2026-11' });
    await expect(
      ok.service.monthStatus(user, '2026-11'),
    ).resolves.toMatchObject({
      notRunnableReason: null,
    });
  });

  it('passes the salary month’s two loose-end counts through', async () => {
    const { service } = build({
      firstSalaryMonth: '2026-09',
      lockedMonths: ['2026-09'],
      pending: 4,
      missing: 7,
    });
    await expect(service.monthStatus(user, '2026-10')).resolves.toMatchObject({
      pendingLeaveRequests: 4,
      missingCheckouts: 7,
    });
  });

  it('carries the lock answer for the caller and the owner name (28-4)', async () => {
    const { service } = build({
      firstSalaryMonth: '2026-10',
      lockedMonths: [],
      runs: [
        {
          month: '2026-10',
          status: 'completed',
          summary: { divisor: 'fixed-26' },
        },
      ],
    });
    await expect(service.monthStatus(user, '2026-10')).resolves.toMatchObject({
      ownerName: 'Owner',
      canLock: false,
      lockBlockedReason: 'Only Owner can lock salary',
    });
  });

  it('the owner sees canLock true for the ended salary month (28-4)', async () => {
    const { service } = build({
      firstSalaryMonth: '2026-10',
      lockedMonths: [],
      ownerId: 'admin-1',
      runs: [
        {
          month: '2026-10',
          status: 'completed',
          approved_at: '2026-12-02T00:00:00Z',
          summary: { divisor: 'fixed-26' },
        },
      ],
    });
    await expect(service.monthStatus(user, '2026-10')).resolves.toMatchObject({
      ownerName: 'Owner',
      canLock: true,
      lockBlockedReason: null,
    });
  });

  it('a lock read failure is a 500, not a false answer', async () => {
    const { service } = build({ locksError: { message: 'down' } });
    await expect(service.monthStatus(user, '2026-10')).rejects.toMatchObject({
      status: 500,
    });
  });

  it('a run read failure is a 500', async () => {
    const { service } = build({ runsError: { message: 'down' } });
    await expect(service.monthStatus(user, '2026-10')).rejects.toMatchObject({
      status: 500,
    });
  });

  it('a loose-end count failure is a 500', async () => {
    const { service } = build({ countsError: true });
    await expect(service.monthStatus(user, '2026-10')).rejects.toMatchObject({
      status: 500,
    });
  });
});

describe('PayrollMonthStatusService — approval (28-19)', () => {
  const run = (over: Record<string, unknown> = {}) => ({
    month: '2026-10',
    status: 'completed',
    approved_at: null,
    approved_by: null,
    summary: { divisor: 'fixed-26' },
    ...over,
  });
  const ownerCaller = { firstSalaryMonth: '2026-10', ownerId: 'admin-1' };

  it('no completed run: state none, nothing to approve', async () => {
    const { service } = build({ ...ownerCaller, runs: [] });
    const v = await service.monthStatus(user, '2026-10');
    expect(v.approval).toEqual({
      state: 'none',
      approvedAt: null,
      approvedByName: null,
      canApprove: false,
    });
  });

  it('an unapproved run is pending; the owner can approve, the lock says approve first', async () => {
    const { service } = build({ ...ownerCaller, runs: [run()] });
    const v = await service.monthStatus(user, '2026-10');
    expect(v.approval).toMatchObject({ state: 'pending', canApprove: true });
    expect(v.canLock).toBe(false);
    expect(v.lockBlockedReason).toBe(
      'Approve the October run first, then lock',
    );
  });

  it('a non-owner never gets canApprove, whatever the run state', async () => {
    const { service } = build({ firstSalaryMonth: '2026-10', runs: [run()] });
    const v = await service.monthStatus(user, '2026-10');
    expect(v.approval.state).toBe('pending');
    expect(v.approval.canApprove).toBe(false);
  });

  it('an approved run reads approved with who and when, and unlocks the lock', async () => {
    const { service } = build({
      ...ownerCaller,
      runs: [
        run({ approved_at: '2026-12-02T00:00:00Z', approved_by: 'admin-1' }),
      ],
    });
    const v = await service.monthStatus(user, '2026-10');
    expect(v.approval).toEqual({
      state: 'approved',
      approvedAt: '2026-12-02T00:00:00Z',
      approvedByName: 'Asha',
      canApprove: false,
    });
    expect(v.canLock).toBe(true);
  });

  it('an extra staged after approval demotes it to pending (decision 3)', async () => {
    const { service } = build({
      ...ownerCaller,
      staged: 1,
      stagedLate: 1,
      runs: [
        run({ approved_at: '2026-12-02T00:00:00Z', approved_by: 'admin-1' }),
      ],
    });
    const v = await service.monthStatus(user, '2026-10');
    expect(v.approval.state).toBe('pending');
    expect(v.approval.approvedAt).toBeNull();
    expect(v.approval.approvedByName).toBeNull();
    // approving is refused while the extra is staged, same as the lock
    expect(v.approval.canApprove).toBe(false);
    expect(v.canLock).toBe(false);
  });

  it('a locked month or a run in flight cannot be approved', async () => {
    const locked = build({
      ...ownerCaller,
      lockedMonths: ['2026-10'],
      runs: [run()],
    });
    expect(
      (await locked.service.monthStatus(user, '2026-10')).approval.canApprove,
    ).toBe(false);
    const inFlight = build({
      ...ownerCaller,
      runs: [run(), run({ status: 'running', summary: null })],
    });
    expect(
      (await inFlight.service.monthStatus(user, '2026-10')).approval.canApprove,
    ).toBe(false);
  });
});
