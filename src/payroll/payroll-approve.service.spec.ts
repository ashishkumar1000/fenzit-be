import { HttpException } from '@nestjs/common';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';
import { PayrollApproveService } from './payroll-approve.service';
import type { PayrollClock } from './payroll-clock.service';

/**
 * Story 28-19 — the owner approves the latest completed run. One transaction
 * under the month's advisory key reads the gate facts, then stamps the run
 * row only while it is still unapproved. The stand-in tx routes by SQL shape
 * and throws on anything unexpected.
 */
type RunRow = {
  id: string;
  status: string;
  divisor?: string | null;
  approved_at?: string | null;
};

function build(
  opts: {
    foundMonth?: string | null; // null = run not in this tenant
    foundError?: boolean;
    foundStatus?: string;
    owner?: { user_id: string; name: string | null; disabled: boolean } | null;
    runs?: RunRow[];
    stagedCount?: number;
    lockedMonths?: string[];
    divisor?: string;
    today?: string;
    stampRowCount?: number;
  } = {},
) {
  const txQueries: Array<[string, unknown[]?]> = [];
  const auditCalls: Array<Record<string, unknown>> = [];
  const runLookups: Array<Array<[string, unknown]>> = [];

  const tx = {
    query: jest.fn((sql: string, params?: unknown[]) => {
      txQueries.push([sql, params]);
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
      if (sql.includes('m.is_owner')) {
        return {
          rows:
            opts.owner === null
              ? []
              : [
                  opts.owner ?? {
                    user_id: 'owner-1',
                    name: 'Asha',
                    disabled: false,
                  },
                ],
        };
      }
      if (sql.includes('payroll_settings')) {
        return {
          rows: [
            {
              divisor_convention: opts.divisor ?? 'fixed-26',
              first_salary_month: '2026-10',
            },
          ],
        };
      }
      if (sql.includes('from public.payroll_month_locks')) {
        return { rows: (opts.lockedMonths ?? []).map((month) => ({ month })) };
      }
      if (sql.includes('from public.payroll_runs')) {
        return {
          rows: (
            opts.runs ?? [
              { id: 'run-1', status: 'completed', approved_at: null },
            ]
          ).map((r) => ({ divisor: 'fixed-26', approved_at: null, ...r })),
        };
      }
      if (sql.includes('payroll_off_cycle_lines')) {
        return { rows: [{ n: opts.stagedCount ?? 0 }] };
      }
      if (sql.includes('update public.payroll_runs')) {
        return { rows: [], rowCount: opts.stampRowCount ?? 1 };
      }
      throw new Error(`unexpected SQL in the approve tx: ${sql}`);
    }),
  };
  const pg = {
    withTransaction: jest.fn((work: (c: unknown) => Promise<unknown>) =>
      work(tx),
    ),
  } as unknown as jest.Mocked<PgPoolFactory>;

  const from = jest.fn(() => {
    const filters: Array<[string, unknown]> = [];
    const b: Record<string, unknown> = {};
    b['select'] = jest.fn(() => b);
    b['eq'] = jest.fn((col: string, val: unknown) => {
      filters.push([col, val]);
      return b;
    });
    b['maybeSingle'] = jest.fn(() => {
      runLookups.push(filters);
      if (opts.foundError) {
        return Promise.resolve({ data: null, error: { message: 'down' } });
      }
      const month = 'foundMonth' in opts ? opts.foundMonth : '2026-10';
      return Promise.resolve({
        data:
          month === null
            ? null
            : { month, status: opts.foundStatus ?? 'completed' },
        error: null,
      });
    });
    return b;
  });
  const rpc = jest.fn((fn: string, args: Record<string, unknown>) => {
    auditCalls.push({ fn, ...args });
    return Promise.resolve({ data: null, error: null });
  });
  const factory = {
    createAdmin: jest.fn(() => ({ from, rpc })),
  } as unknown as jest.Mocked<SupabaseClientFactory>;
  const clock = {
    today: jest.fn(() => Promise.resolve(opts.today ?? '2026-11-05')),
  } as unknown as PayrollClock;

  return {
    service: new PayrollApproveService(factory, pg, clock),
    txQueries,
    auditCalls,
    runLookups,
  };
}

async function httpError(
  promise: Promise<unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    await promise;
  } catch (e) {
    const http = e as HttpException;
    return {
      status: http.getStatus(),
      body: http.getResponse() as Record<string, unknown>,
    };
  }
  throw new Error('expected the call to be refused');
}

const owner: RequestUser = {
  userId: 'owner-1',
  tenantId: 'tenant-A',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};
const admin: RequestUser = { ...owner, userId: 'admin-2' };
const stamps = (q: Array<[string, unknown[]?]>) =>
  q.filter((x) => String(x[0]).includes('update public.payroll_runs'));

describe('PayrollApproveService (28-19)', () => {
  it('the owner approves the latest completed run: one stamp, one audit row', async () => {
    const t = build();
    await t.service.approve(owner, 'run-1');

    const [stamp] = stamps(t.txQueries);
    expect(stamp[1]).toEqual(['run-1', 'tenant-A', 'owner-1']);
    expect(String(stamp[0])).toContain('approved_at is null');
    expect(t.auditCalls).toHaveLength(1);
    expect(t.auditCalls[0]).toMatchObject({
      p_action: 'payroll.month_approved',
      p_actor: 'owner-1',
      p_tenant_id: 'tenant-A',
      p_details: { month: '2026-10', runId: 'run-1' },
    });
  });

  it('takes the month advisory key before reading any fact', async () => {
    const t = build();
    await t.service.approve(owner, 'run-1');
    expect(String(t.txQueries[0][0])).toContain('pg_advisory_xact_lock');
    expect(String(t.txQueries[0][1]?.[0])).toContain('tenant-A');
  });

  it('an admin who is not the owner is refused 403 and nothing is stamped', async () => {
    const t = build();
    const err = await httpError(t.service.approve(admin, 'run-1'));
    expect(err.status).toBe(403);
    expect(err.body).toMatchObject({
      error_code: 'PAYROLL_OWNER_ONLY',
      message: 'Only Asha can approve salary',
    });
    expect(stamps(t.txQueries)).toHaveLength(0);
    expect(t.auditCalls).toHaveLength(0);
  });

  it('no owner set refuses with its own copy; a disabled owner blocks the admins', async () => {
    const none = build({ owner: null });
    const e1 = await httpError(none.service.approve(owner, 'run-1'));
    expect(e1.status).toBe(403);
    expect(String(e1.body.message)).toContain('has no owner set');
    expect(stamps(none.txQueries)).toHaveLength(0);

    const off = build({
      owner: { user_id: 'owner-1', name: 'Asha', disabled: true },
    });
    const e2 = await httpError(off.service.approve(admin, 'run-1'));
    expect(e2.status).toBe(403);
    expect(String(e2.body.message)).toContain('account is disabled');
    expect(stamps(off.txQueries)).toHaveLength(0);
  });

  it("another company's run id is a 404 and the lookup is tenant-filtered", async () => {
    const t = build({ foundMonth: null });
    const err = await httpError(t.service.approve(owner, 'run-of-B'));
    expect(err.status).toBe(404);
    expect(err.body.error_code).toBe('RESOURCE_NOT_FOUND');
    expect(t.runLookups[0]).toEqual(
      expect.arrayContaining([
        ['tenant_id', 'tenant-A'],
        ['id', 'run-of-B'],
      ]),
    );
    expect(t.txQueries).toHaveLength(0);
  });

  it('a failed run lookup is a 500, not a 404', async () => {
    const t = build({ foundError: true });
    const err = await httpError(t.service.approve(owner, 'run-1'));
    expect(err.status).toBe(500);
  });

  it('approving a run that is not the latest completed one is 409 STALE', async () => {
    const t = build({
      runs: [
        { id: 'run-new', status: 'completed' },
        { id: 'run-old', status: 'completed' },
      ],
    });
    const err = await httpError(t.service.approve(owner, 'run-old'));
    expect(err.status).toBe(409);
    expect(err.body.error_code).toBe('PAYROLL_RUN_STALE');
    expect(stamps(t.txQueries)).toHaveLength(0);
  });

  it.each(['failed', 'queued', 'running', 'cancelled'])(
    'a %s run id is refused with its own sentence, not "not the latest"',
    async (foundStatus) => {
      const t = build({ foundStatus });
      const err = await httpError(t.service.approve(owner, 'run-1'));
      expect(err.status).toBe(409);
      expect(String(err.body.message)).toContain('did not finish');
      expect(t.txQueries).toHaveLength(0);
    },
  );

  it('approving again is a no-op: no second audit row', async () => {
    const t = build({
      runs: [
        {
          id: 'run-1',
          status: 'completed',
          approved_at: '2026-12-02T00:00:00Z',
        },
      ],
      stampRowCount: 0, // `where approved_at is null` matched nothing
    });
    await expect(t.service.approve(owner, 'run-1')).resolves.toBeUndefined();
    expect(t.auditCalls).toHaveLength(0);
  });

  it.each([
    ['a run still in flight', { runs: [{ id: 'r', status: 'running' }] }],
    [
      'a month with only a queued run',
      { runs: [{ id: 'r', status: 'queued' }] },
    ],
    ['a staged extra outside the run', { stagedCount: 1 }],
    ['a locked month', { lockedMonths: ['2026-10'] }],
    ['a divisor changed since the run', { divisor: 'fixed-30' }],
    ['a month that has not ended', { today: '2026-10-20' }],
  ])('refuses %s with 409 and stamps nothing', async (_name, patch) => {
    const t = build(patch);
    const err = await httpError(t.service.approve(owner, 'run-1'));
    expect(err.status).toBe(409);
    expect(stamps(t.txQueries)).toHaveLength(0);
    expect(t.auditCalls).toHaveLength(0);
  });

  it('a run in flight beside a completed one is refused (a re-run is under way)', async () => {
    const t = build({
      runs: [
        { id: 'run-new', status: 'running' },
        { id: 'run-1', status: 'completed' },
      ],
    });
    const err = await httpError(t.service.approve(owner, 'run-1'));
    expect(err.status).toBe(409);
    expect(stamps(t.txQueries)).toHaveLength(0);
  });
});
