import { HttpException } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';
import { PayrollLockService } from './payroll-lock.service';
import type { PayrollClock } from './payroll-clock.service';

/**
 * Story 28-4 — the owner-only lock. One transaction: the exclusive advisory
 * key, the owner + settings + locks + runs reads, the gate, the lock insert
 * and the date-of-issue write. The stand-in tx routes by SQL shape and throws
 * on anything unexpected, so a new read cannot ship silently. The audit row
 * is post-commit and never undoes the lock.
 */
type RunRow = {
  status: string;
  divisor: string | null;
  approved_at?: string | null;
};

/** The locked-month receipt the owner reads: one copy for the lock's own test
 *  and the pin against the backfill migration's SQL. */
const RECEIPT_COPY = {
  statement:
    'You cannot make any changes to salary, deductions or attendance for this month.',
  permanence:
    'Once the month is locked, it cannot be opened again. You cannot run the salary again or change any payslip.',
  remedy:
    "If anything is missed, you can add it to the next month's salary. It will be paid along with the next month's salary.",
};

function build(
  opts: {
    owner?: { user_id: string; name: string | null; disabled: boolean } | null;
    firstSalaryMonth?: string | null;
    divisor?: string;
    lockedMonths?: string[];
    runRows?: RunRow[];
    stagedCount?: number;
    countThrows?: boolean;
    insertRows?: Array<Record<string, unknown>>;
    today?: string;
    lockRow?: Record<string, unknown> | null;
    rpcRejects?: unknown;
  } = {},
) {
  const txQueries: Array<[string, unknown[]?]> = [];
  const rpcCalls: Array<Record<string, unknown>> = [];

  const tx = {
    query: jest.fn((sql: string, params?: unknown[]) => {
      txQueries.push([sql, params]);
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
      if (sql.includes('m.is_owner')) {
        return {
          rows: opts.owner === null ? [] : [opts.owner ?? defaultOwner],
        };
      }
      if (sql.includes('payroll_settings')) {
        return {
          rows: [
            {
              divisor_convention: opts.divisor ?? 'fixed-26',
              first_salary_month:
                'firstSalaryMonth' in opts ? opts.firstSalaryMonth : '2026-10',
            },
          ],
        };
      }
      if (sql.includes('from public.payroll_month_locks')) {
        return {
          rows: (opts.lockedMonths ?? []).map((month) => ({ month })),
        };
      }
      if (sql.includes('from public.payroll_runs')) {
        return {
          rows: opts.runRows ?? [
            {
              status: 'completed',
              approved_at: '2026-12-02T00:00:00Z',
              divisor: opts.divisor ?? 'fixed-26',
            },
          ],
        };
      }
      if (sql.includes('payroll_off_cycle_lines')) {
        if (opts.countThrows) throw new Error('count down');
        return { rows: [{ n: opts.stagedCount ?? 0 }] };
      }
      if (sql.includes('insert into public.payroll_month_locks')) {
        return {
          rows: 'insertRows' in opts ? opts.insertRows : [lockRow()],
        };
      }
      if (sql.includes('update public.payroll_payslips')) {
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`unexpected SQL in the lock tx: ${sql}`);
    }),
  };
  const pg = {
    withTransaction: jest.fn((work: (c: unknown) => Promise<unknown>) =>
      work(tx),
    ),
  } as unknown as jest.Mocked<PgPoolFactory>;

  const rpc =
    opts.rpcRejects !== undefined
      ? jest.fn().mockRejectedValue(opts.rpcRejects)
      : jest
          .fn()
          .mockImplementation((fn: string, args: Record<string, unknown>) => {
            rpcCalls.push({ fn, ...args });
            return Promise.resolve({ data: null, error: null });
          });

  const from = jest.fn(() => {
    const b: Record<string, unknown> = {};
    for (const m of ['eq', 'select']) b[m] = jest.fn(() => b);
    b['maybeSingle'] = jest.fn(() =>
      Promise.resolve({ data: opts.lockRow ?? null, error: null }),
    );
    return b;
  });
  const factory = {
    createAdmin: jest.fn(() => ({ from, rpc })),
  } as unknown as jest.Mocked<SupabaseClientFactory>;

  const clock = {
    today: jest.fn(() => Promise.resolve(opts.today ?? '2026-11-05')),
  } as unknown as PayrollClock;

  const service = new PayrollLockService(factory, pg, clock);
  return { service, tx, txQueries, rpcCalls, clock };
}

const defaultOwner = { user_id: 'admin-1', name: 'Asha', disabled: false };
const lockRow = (overrides: Record<string, unknown> = {}) => ({
  month: '2026-10',
  locked_by: 'admin-1',
  locked_at: '2026-11-05T10:00:00.000Z',
  confirmation: { statement: 'final' },
  ...overrides,
});

async function httpError(
  promise: Promise<unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    await promise;
    throw new Error('expected the call to be refused');
  } catch (e) {
    const http = e as HttpException;
    return {
      status: http.getStatus(),
      body: http.getResponse() as Record<string, unknown>,
    };
  }
}

const ownerAdmin: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-A',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};
const secondAdmin: RequestUser = { ...ownerAdmin, userId: 'admin-2' };

const issuedUpdates = (queries: Array<[string, unknown[]?]>) =>
  queries.filter((q) =>
    String(q[0]).includes('update public.payroll_payslips'),
  );

describe('PayrollLockService — owner-only (28-4)', () => {
  it('a non-owner is refused 403 and writes nothing', async () => {
    const t = build();
    const err = await httpError(t.service.lock(secondAdmin, '2026-10'));
    expect(err.status).toBe(403);
    expect(err.body).toMatchObject({
      error_code: 'PAYROLL_OWNER_ONLY',
      message: 'Only Asha can lock salary',
    });
    expect(
      t.txQueries.filter((q) => String(q[0]).includes('insert into')),
    ).toHaveLength(0);
    expect(issuedUpdates(t.txQueries)).toHaveLength(0);
  });

  it('a company with no owner refuses everyone with its own copy', async () => {
    const t = build({ owner: null });
    const err = await httpError(t.service.lock(ownerAdmin, '2026-10'));
    expect(err.status).toBe(403);
    expect(String(err.body.message)).toContain('has no owner set');
  });

  it('the owner locks: one insert and one date-of-issue write, both after the gate', async () => {
    const t = build();
    const view = await t.service.lock(ownerAdmin, '2026-10');
    expect(view).toMatchObject({ month: '2026-10' });

    const inserts = t.txQueries.filter((q) =>
      String(q[0]).includes('insert into public.payroll_month_locks'),
    );
    expect(inserts).toHaveLength(1);
    const issued = issuedUpdates(t.txQueries);
    expect(issued).toHaveLength(1);
    expect(issued[0][1]).toEqual(['tenant-A', '2026-10', '2026-11-05']);

    const insertIndex = t.txQueries.findIndex((q) =>
      String(q[0]).includes('insert into public.payroll_month_locks'),
    );
    const issuedIndex = t.txQueries.findIndex((q) =>
      String(q[0]).includes('update public.payroll_payslips'),
    );
    expect(issuedIndex).toBeGreaterThan(insertIndex);
    expect(t.rpcCalls[0]).toMatchObject({
      p_action: 'payroll.month_locked',
      p_details: { month: '2026-10', issuedOn: '2026-11-05' },
    });
  });

  it('refuses while a staged extra payment waits, after the key, and never lists it', async () => {
    const t = build({ stagedCount: 2 });
    const err = await httpError(t.service.lock(ownerAdmin, '2026-10'));
    expect(err.status).toBe(409);
    expect(err.body['error_code']).toBe('PAYROLL_EXTRAS_NOT_IN_RUN');
    expect(String(err.body['message'])).toBe(
      '2 extra payments for October 2026 are not in the last run — run again, or cancel any for Employees who have left',
    );
    const keyAt = t.txQueries.findIndex((q) =>
      String(q[0]).includes('pg_advisory_xact_lock'),
    );
    const countAt = t.txQueries.findIndex((q) =>
      String(q[0]).includes('payroll_off_cycle_lines'),
    );
    expect(keyAt).toBeLessThan(countAt);
    expect(t.txQueries[countAt][1]).toEqual(['tenant-A', '2026-10']);
    expect(
      t.txQueries.some((q) =>
        String(q[0]).includes('insert into public.payroll_month_locks'),
      ),
    ).toBe(false);
  });

  it('fails closed when the staged count cannot be read — nothing is locked', async () => {
    const t = build({ countThrows: true });
    const err = await httpError(t.service.lock(ownerAdmin, '2026-10'));
    expect(err.status).toBe(500);
    expect(String(err.body['message'])).toBe(
      'Failed to lock the payroll month',
    );
    expect(
      t.txQueries.some((q) =>
        String(q[0]).includes('insert into public.payroll_month_locks'),
      ),
    ).toBe(false);
  });

  it('stores an empty staged list and the next-month remedy on a successful lock', async () => {
    const t = build();
    await t.service.lock(ownerAdmin, '2026-10');
    const insert = t.txQueries.find((q) =>
      String(q[0]).includes('insert into public.payroll_month_locks'),
    );
    // The receipt the owner reads is this exact copy — a drift here changes
    // what a permanently locked month tells them.
    expect(JSON.parse(String(insert?.[1]?.[3]))).toEqual({
      ...RECEIPT_COPY,
      stagedOffCycleLines: [],
    });
  });

  // The migration rewrites the copy stored on earlier locks and holds its own
  // SQL copy of the same sentences. This pins the two together: a one-word
  // drift would make months locked before and after the deploy read
  // differently while every other test stays green.
  it('the receipt backfill migration carries the same copy the lock writes', () => {
    const sql = readFileSync(
      resolve(
        __dirname,
        '../../supabase/migrations/20261211000001_payroll_lock_receipt_copy.sql',
      ),
      'utf8',
    );
    for (const sentence of Object.values(RECEIPT_COPY)) {
      // SQL doubles the apostrophe; compare the same quote shape.
      expect(sql).toContain(sentence.replace(/'/g, "''"));
    }
  });

  it('takes the exclusive advisory key as the first statement', async () => {
    const t = build();
    await t.service.lock(ownerAdmin, '2026-10');
    expect(String(t.txQueries[0][0])).toContain('pg_advisory_xact_lock');
    expect(String(t.txQueries[0][0])).not.toContain('_shared');
  });

  it('a lost primary-key race answers 409 and never dates the payslips', async () => {
    const t = build({ insertRows: [] });
    const err = await httpError(t.service.lock(ownerAdmin, '2026-10'));
    expect(err.status).toBe(409);
    expect(err.body.error_code).toBe('PAYROLL_MONTH_LOCKED');
    expect(issuedUpdates(t.txQueries)).toHaveLength(0);
  });

  it.each([
    ['queued', [{ status: 'queued', divisor: null }]],
    ['running', [{ status: 'running', divisor: null }]],
  ])('refuses locking while the run is %s', async (_name, runRows) => {
    const t = build({ runRows });
    const err = await httpError(t.service.lock(ownerAdmin, '2026-10'));
    expect(err.body.error_code).toBe('PAYROLL_RUN_IN_PROGRESS');
    expect(
      t.txQueries.filter((q) => String(q[0]).includes('insert into')),
    ).toHaveLength(0);
  });

  it('refuses a month whose every run failed', async () => {
    const t = build({ runRows: [{ status: 'failed', divisor: null }] });
    const err = await httpError(t.service.lock(ownerAdmin, '2026-10'));
    expect(err.body.error_code).toBe('PAYROLL_MONTH_NOT_RUN');
  });

  it('compares the LATEST completed run’s divisor, ignoring an older one', async () => {
    const t = build({
      divisor: 'fixed-30',
      runRows: [
        {
          status: 'completed',
          approved_at: '2026-12-02T00:00:00Z',
          divisor: 'fixed-30',
        },
        {
          status: 'completed',
          approved_at: '2026-12-02T00:00:00Z',
          divisor: 'fixed-26',
        },
      ],
    });
    await expect(t.service.lock(ownerAdmin, '2026-10')).resolves.toMatchObject({
      month: '2026-10',
    });
    // The newest completed run must come from the SQL, not from row order:
    // an older completed run's divisor must never decide the lock.
    const runsSql = String(
      t.txQueries
        .map(([q]) => String(q))
        .find((q) => q.includes('from public.payroll_runs')),
    );
    expect(runsSql).toContain('order by finished_at desc nulls last');
  });

  it('refuses when the divisor changed after the last run', async () => {
    const t = build({
      divisor: 'fixed-30',
      runRows: [
        {
          status: 'completed',
          approved_at: '2026-12-02T00:00:00Z',
          divisor: 'fixed-26',
        },
      ],
    });
    const err = await httpError(t.service.lock(ownerAdmin, '2026-10'));
    expect(err.status).toBe(409);
    expect(err.body).toMatchObject({
      error_code: 'PAYROLL_DIVISOR_CHANGED',
      message:
        'The wage divisor was changed after the last October run — run October again, then lock',
    });
  });

  it('refuses a month that has not ended, using the injected clock', async () => {
    const t = build({ today: '2026-10-31' });
    const err = await httpError(t.service.lock(ownerAdmin, '2026-10'));
    expect(err.body.error_code).toBe('PAYROLL_MONTH_NOT_ENDED');
  });

  it('an audit failure never undoes the lock', async () => {
    const t = build({ rpcRejects: new Error('audit down') });
    await expect(t.service.lock(ownerAdmin, '2026-10')).resolves.toMatchObject({
      month: '2026-10',
    });
  });

  it('isLocked answers the boolean, and get serves the lock or 404s', async () => {
    const locked = build({ lockRow: lockRow() });
    await expect(locked.service.isLocked('tenant-A', '2026-10')).resolves.toBe(
      true,
    );
    await expect(
      locked.service.get(ownerAdmin, '2026-10'),
    ).resolves.toMatchObject({ month: '2026-10' });

    const unlocked = build({ lockRow: null });
    await expect(
      unlocked.service.isLocked('tenant-A', '2026-10'),
    ).resolves.toBe(false);
    await expect(
      unlocked.service.get(ownerAdmin, '2026-10'),
    ).rejects.toMatchObject({ status: 404 });
  });
});

describe('PayrollLockService — needs the approval (28-19)', () => {
  it('an unapproved latest run is refused 409 and writes nothing', async () => {
    const t = build({
      runRows: [
        { status: 'completed', divisor: 'fixed-26', approved_at: null },
      ],
    });
    const err = await httpError(t.service.lock(ownerAdmin, '2026-10'));
    expect(err.status).toBe(409);
    expect(err.body).toMatchObject({
      error_code: 'PAYROLL_RUN_NOT_APPROVED',
      message: 'Approve the October run first, then lock',
    });
    expect(
      t.txQueries.filter((q) => String(q[0]).includes('insert into')),
    ).toHaveLength(0);
    expect(issuedUpdates(t.txQueries)).toHaveLength(0);
  });

  it('a non-owner still gets the owner refusal, not the approval one', async () => {
    const t = build({
      runRows: [
        { status: 'completed', divisor: 'fixed-26', approved_at: null },
      ],
    });
    const err = await httpError(t.service.lock(secondAdmin, '2026-10'));
    expect(err.body.error_code).toBe('PAYROLL_OWNER_ONLY');
  });
});
