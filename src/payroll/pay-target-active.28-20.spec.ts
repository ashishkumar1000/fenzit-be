import { HttpException } from '@nestjs/common';
import type { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';
import { TENANT, company, type Row } from '../members/tree-fixture-spec';
import { SalaryStructuresService } from './salary-structures.service';
import { PayrollPfExclusionService } from './pf-exclusion.service';
import { PayrollRunOverrideService } from './payroll-run-override.service';
import type { PayrollLockService } from './payroll-lock.service';

/**
 * Plan 28-20: the three pay-target writes use the REAL guard (not mocked) with
 * requireActive. Requirement: a removed, deactivated or invited employee is
 * refused with the plain 422 copy and NOTHING is written (no upsert, no audit
 * rpc); an active employee is not refused for inactivity.
 */
const COPY = 'This person is not an active employee.';
const OWNER = 'owner';

function caller(userId = OWNER): RequestUser {
  return {
    userId,
    tenantId: TENANT,
    role: Role.COMPANY_ADMIN,
    platformAdmin: false,
    rawJwt: 'jwt',
  } as RequestUser;
}

/** One fake service-role client: serves the guard's tree read, the services'
 *  membership probe, and records every write attempt. */
function fakeAdmin(rows: Row[]) {
  const writes: string[] = [];
  const tree = rows.map(({ disabled, ...r }) => ({
    ...r,
    users: { disabled },
  }));
  const from = jest.fn(() => {
    const b: Record<string, unknown> = {};
    for (const n of ['select', 'eq', 'neq', 'order', 'limit', 'lte', 'in']) {
      b[n] = jest.fn(() => b);
    }
    for (const n of ['upsert', 'insert', 'update', 'delete']) {
      b[n] = jest.fn(() => {
        writes.push(n);
        return b;
      });
    }
    b['range'] = jest.fn((a: number, z: number) =>
      Promise.resolve({ data: tree.slice(a, z + 1), error: null }),
    );
    const probe = () => Promise.resolve({ data: { id: 'm-1' }, error: null });
    b['maybeSingle'] = jest.fn(probe);
    b['single'] = jest.fn(probe);
    b['then'] = (resolve: (v: unknown) => void) =>
      resolve({ data: [], error: null });
    return b;
  });
  const rpc = jest.fn(() => {
    writes.push('rpc');
    return Promise.resolve({ data: null, error: null });
  });
  const factory = {
    createAdmin: () => ({ from, rpc }),
  } as unknown as SupabaseClientFactory;
  return { factory, writes };
}

const lock = { isLocked: jest.fn().mockResolvedValue(false) };

const calls: Array<
  [string, (f: SupabaseClientFactory, subject: string) => Promise<unknown>]
> = [
  [
    'salary structure save',
    (f, s) =>
      new SalaryStructuresService(f).save(caller(), s, {
        effectiveFrom: '2026-09-01',
        lines: [],
      } as never),
  ],
  [
    'PF exclusion save',
    (f, s) =>
      new PayrollPfExclusionService(f).save(caller(), s, {
        excluded: true,
      } as never),
  ],
  [
    'payroll run override save',
    (f, s) =>
      new PayrollRunOverrideService(
        f,
        lock as unknown as PayrollLockService,
      ).save(caller(), s, {
        month: '2026-10',
        field: 'tds',
        amount: '100.00',
        acknowledgedLiability: true,
      } as never),
  ],
];

async function refusal(p: Promise<unknown>) {
  try {
    await p;
    return null;
  } catch (e) {
    const h = e as HttpException;
    const body = h.getResponse?.() as { message?: string } | undefined;
    return { status: h.getStatus?.(), message: body?.message };
  }
}

describe.each(calls)('%s requires an active subject', (_name, run) => {
  it.each(['removed', 'deactivated', 'invited'])(
    'a %s employee is refused with 422 and nothing is written',
    async (status) => {
      const { factory, writes } = fakeAdmin(
        company({ e2: { status: status as Row['status'] } }),
      );
      expect(await refusal(run(factory, 'e2'))).toEqual({
        status: 422,
        message: COPY,
      });
      expect(writes).toEqual([]);
    },
  );

  it('an active employee is not refused for inactivity', async () => {
    const { factory } = fakeAdmin(company());
    const out = await refusal(run(factory, 'e2'));
    expect(out?.message).not.toBe(COPY);
  });

  it('the owner as subject is still 403, never the inactivity copy', async () => {
    const { factory, writes } = fakeAdmin(company());
    expect(await refusal(run(factory, OWNER))).toMatchObject({ status: 403 });
    expect(writes).toEqual([]);
  });
});
