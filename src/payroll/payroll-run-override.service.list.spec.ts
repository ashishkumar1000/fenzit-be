import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { ErrorCode } from '../common/enums/error-code.enum';
import { Role } from '../common/enums/role.enum';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { PayrollLockService } from './payroll-lock.service';
import { PayrollRunOverrideService } from './payroll-run-override.service';
/** Review-list mapping, filters, >100-id chunking and read-error mapping. */
const TENANT = 't1';
const USER_ID = '00000000-0000-4000-8000-0000000000a1';
const MEMBERSHIP = 'membership-1';
const MONTH = '2026-11';
const ownerUser: RequestUser = {
  userId: 'owner-1',
  tenantId: TENANT,
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};
interface Op {
  table: string;
  ops: unknown[][];
}
interface Outcome {
  data: unknown;
  error: unknown;
}
function build(handler: (op: Op) => Outcome) {
  const ops: Op[] = [];
  const from = jest.fn((table: string) => {
    const op: Op = { table, ops: [] };
    ops.push(op);
    const b: Record<string, jest.Mock> = {};
    for (const m of ['eq', 'in', 'order'])
      b[m] = jest.fn((...args: unknown[]) => {
        op.ops.push([m, ...args]);
        return b;
      });
    b['select'] = jest.fn(() => b);
    b['then'] = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
      Promise.resolve(handler(op)).then(res, rej);
    b['maybeSingle'] = jest.fn(() => Promise.resolve(handler(op)));
    return b;
  });
  const rpc = jest.fn(() => Promise.resolve({ data: null, error: null }));
  const service = new PayrollRunOverrideService(
    { createAdmin: () => ({ from, rpc }) } as unknown as SupabaseClientFactory,
    {
      isLocked: jest.fn(() => Promise.resolve(false)),
    } as unknown as PayrollLockService,
  );
  return { service, ops };
}
const errorOf = (e: unknown) =>
  (e as { getStatus(): number; getResponse(): unknown }).getResponse();
describe('PayrollRunOverrideService.list — mapping, filters and errors', () => {
  it('joins names, formats money, drops vanished memberships and sorts by name then field', async () => {
    const rows = [
      { membership_id: 'm-1', field: 'tds', amount: 100, updated_at: 'a' },
      {
        membership_id: 'm-1',
        field: 'pf_employee',
        amount: '50.5',
        updated_at: 'b',
      },
      {
        membership_id: 'm-2',
        field: 'esi_employee',
        amount: 0,
        updated_at: 'c',
      },
      { membership_id: 'm-gone', field: 'tds', amount: 10, updated_at: 'd' },
      { membership_id: 'm-3', field: 'tds', amount: 5, updated_at: 'e' },
    ];
    const t = build((op) => {
      if (op.table === 'payroll_run_overrides')
        return { data: rows, error: null };
      if (op.table === 'memberships')
        return {
          data: [
            { id: 'm-1', user_id: 'u-1', employee_code: 'EMP-001' },
            { id: 'm-2', user_id: 'u-2', employee_code: null },
            { id: 'm-3', user_id: 'u-3', employee_code: null },
          ],
          error: null,
        };
      if (op.table === 'users')
        return {
          data: [
            { id: 'u-1', name: ' Asha ' },
            { id: 'u-2', name: '   ' },
          ],
          error: null,
        };
      throw new Error(`unexpected table ${op.table}`);
    });
    await expect(t.service.list(ownerUser, MONTH)).resolves.toEqual({
      month: MONTH,
      overrides: [
        {
          userId: 'u-1',
          employeeName: 'Asha',
          employeeCode: 'EMP-001',
          field: 'pf_employee',
          amount: '50.50',
          updatedAt: 'b',
        },
        {
          userId: 'u-1',
          employeeName: 'Asha',
          employeeCode: 'EMP-001',
          field: 'tds',
          amount: '100.00',
          updatedAt: 'a',
        },
        {
          userId: 'u-2',
          employeeName: 'Unnamed employee',
          employeeCode: null,
          field: 'esi_employee',
          amount: '0.00',
          updatedAt: 'c',
        },
        {
          userId: 'u-3',
          employeeName: 'Unnamed employee',
          employeeCode: null,
          field: 'tds',
          amount: '5.00',
          updatedAt: 'e',
        },
      ],
    });
    const overrideQuery = t.ops.find(
      (o) => o.table === 'payroll_run_overrides',
    );
    expect(overrideQuery?.ops).toEqual([
      ['eq', 'tenant_id', TENANT],
      ['eq', 'month', MONTH],
      ['order', 'updated_at', { ascending: false }],
    ]);
    const memberOp = t.ops
      .find((o) => o.table === 'memberships')
      ?.ops.find((o) => o[0] === 'in');
    expect(new Set(memberOp?.[2] as string[])).toEqual(
      new Set(['m-1', 'm-2', 'm-gone', 'm-3']),
    );
  });
  it('chunks membership and user lookups when more than 100 ids need names', async () => {
    const ids = Array.from({ length: 101 }, (_, i) => `m-${i}`);
    const t = build((op) => {
      const wanted = (op.ops.find((o) => o[0] === 'in')?.[2] ?? []) as string[];
      if (op.table === 'payroll_run_overrides')
        return {
          data: ids.map((membership_id, i) => ({
            membership_id,
            field: 'tds',
            amount: i,
            updated_at: 'x',
          })),
          error: null,
        };
      if (op.table === 'memberships')
        return {
          data: wanted.map((id) => ({
            id,
            user_id: `u-${id.slice(2)}`,
            employee_code: null,
          })),
          error: null,
        };
      if (op.table === 'users')
        return {
          data: wanted.map((id) => ({
            id,
            name: `Name ${id.slice(2)}`,
          })),
          error: null,
        };
      throw new Error(`unexpected table ${op.table}`);
    });
    const result = await t.service.list(ownerUser, MONTH);
    expect(result.overrides).toHaveLength(101);
    const chunkCalls = (table: string) =>
      t.ops
        .filter((o) => o.table === table)
        .map((o) => {
          const arg = o.ops.find((x) => x[0] === 'in')?.[2] as string[];
          return arg.length;
        });
    expect(chunkCalls('memberships')).toEqual([100, 1]);
    expect(chunkCalls('users')).toEqual([100, 1]);
  });
  it('narrows the query to the employee and field, and answers no rows without extra reads', async () => {
    const t = build((op) => {
      if (op.table === 'memberships')
        return { data: { id: MEMBERSHIP }, error: null };
      if (op.table === 'payroll_run_overrides')
        return { data: [], error: null };
      throw new Error(`unexpected table ${op.table}`);
    });
    await expect(
      t.service.list(ownerUser, MONTH, { userId: USER_ID, field: 'tds' }),
    ).resolves.toEqual({ month: MONTH, overrides: [] });
    expect(t.ops.filter((o) => o.table === 'users')).toHaveLength(0);
    const overrides = t.ops.find((o) => o.table === 'payroll_run_overrides');
    expect(overrides?.ops).toEqual([
      ['eq', 'tenant_id', TENANT],
      ['eq', 'month', MONTH],
      ['eq', 'membership_id', MEMBERSHIP],
      ['eq', 'field', 'tds'],
      ['order', 'updated_at', { ascending: false }],
    ]);
  });
  it.each([
    [
      'membership lookup fails',
      (op: Op): Outcome =>
        op.table === 'memberships'
          ? { data: null, error: { message: 'boom' } }
          : { data: null, error: null },
      { userId: USER_ID },
    ],
    [
      'override read fails',
      (op: Op): Outcome =>
        op.table === 'payroll_run_overrides'
          ? { data: null, error: { message: 'boom' } }
          : { data: null, error: null },
      {},
    ],
    [
      'member batch read fails',
      (op: Op): Outcome => {
        if (op.table === 'memberships')
          return { data: null, error: { message: 'boom' } };
        if (op.table === 'payroll_run_overrides')
          return {
            data: [
              {
                membership_id: 'm-1',
                field: 'tds',
                amount: 1,
                updated_at: 'a',
              },
            ],
            error: null,
          };
        return { data: null, error: null };
      },
      {},
    ],
    [
      'employee names read fails',
      (op: Op): Outcome => {
        if (op.table === 'users')
          return { data: null, error: { message: 'boom' } };
        if (op.table === 'memberships')
          return {
            data: [{ id: 'm-1', user_id: 'u-1', employee_code: null }],
            error: null,
          };
        if (op.table === 'payroll_run_overrides')
          return {
            data: [
              {
                membership_id: 'm-1',
                field: 'tds',
                amount: 1,
                updated_at: 'a',
              },
            ],
            error: null,
          };
        return { data: null, error: null };
      },
      {},
    ],
  ])('answers 500 when the %s', async (_label, handler, filters) => {
    const t = build(handler);
    const err = await t.service.list(ownerUser, MONTH, filters).catch((e) => e);
    expect((err as { getStatus(): number }).getStatus()).toBe(500);
    expect(errorOf(err)).toEqual({
      error_code: ErrorCode.INTERNAL_SERVER_ERROR,
      message: 'Failed to load the run overrides',
    });
  });
});
