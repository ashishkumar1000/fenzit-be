import 'reflect-metadata';
import { ParseUUIDPipe } from '@nestjs/common';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { ErrorCode } from '../common/enums/error-code.enum';
import { Role } from '../common/enums/role.enum';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { PayrollLockService } from './payroll-lock.service';
import { PayrollRunOverrideService } from './payroll-run-override.service';
import { PayrollRunController } from './payroll-run.controller';

/**
 * The override clear path: validation with pinned messages, membership
 * lookup error/404, delete error, and a successful clear that lets the
 * pay-edit guard accept inactive (removed) employees and audits the clear.
 */
const TENANT = 't1';
const TARGET = '00000000-0000-4000-8000-0000000000a2';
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
  action: string;
  payload?: unknown;
  ops: unknown[][];
}
interface Outcome {
  data: unknown;
  error: unknown;
}
const OK: Outcome = { data: null, error: null };

function build(handler: (op: Op) => Outcome) {
  const ops: Op[] = [];
  const from = jest.fn((table: string) => {
    const op: Op = { table, action: 'select', ops: [] };
    ops.push(op);
    const b: Record<string, jest.Mock> = {};
    for (const m of ['eq', 'in', 'order'])
      b[m] = jest.fn((...args: unknown[]) => {
        op.ops.push([m, ...args]);
        return b;
      });
    b['select'] = jest.fn(() => b);
    b['delete'] = jest.fn(() => {
      op.action = 'delete';
      return b;
    });
    b['then'] = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
      Promise.resolve(handler(op)).then(res, rej);
    const single = jest.fn(() => Promise.resolve(handler(op)));
    b['maybeSingle'] = single;
    b['single'] = single;
    return b;
  });
  const rpc = jest.fn(() => Promise.resolve(OK));
  const admin = { from, rpc };
  const lockService = { isLocked: jest.fn(() => Promise.resolve(false)) };
  const service = new PayrollRunOverrideService(
    { createAdmin: () => admin } as unknown as SupabaseClientFactory,
    lockService as unknown as PayrollLockService,
  );
  return { service, ops, rpc, admin, lockService };
}
const errorOf = (e: unknown) =>
  (e as { getStatus(): number; getResponse(): unknown }).getResponse();
const statusOf = (e: unknown) => (e as { getStatus(): number }).getStatus();
function spyGuard() {
  return jest
    .spyOn(
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../members/write-guard') as {
        assertMayEditPay: (...args: unknown[]) => Promise<void>;
      },
      'assertMayEditPay',
    )
    .mockResolvedValue(undefined);
}

describe('PayrollRunOverrideService.clear', () => {
  beforeEach(() => {
    spyGuard();
  });
  afterEach(() => jest.restoreAllMocks());

  it.each([
    [
      'month',
      '2026-13',
      'tds',
      'month must be a real month written as YYYY-MM',
    ],
    [
      'field',
      MONTH,
      'esi_employer',
      'field must be pf_employee, esi_employee or tds',
    ],
  ])(
    'refuses a malformed %s with 422 and the pinned message before the lock check',
    async (_l, month, field, message) => {
      const t = build(() => {
        throw new Error('no database read expected');
      });
      const err = await t.service
        .clear(ownerUser, TARGET, month, field)
        .catch((e) => e);
      expect(statusOf(err)).toBe(422);
      expect(errorOf(err)).toEqual({
        error_code: ErrorCode.VALIDATION_ERROR,
        message,
      });
      expect(t.lockService.isLocked).not.toHaveBeenCalled();
    },
  );

  it('answers 500 on a membership read error and 404 when the member is absent', async () => {
    const errorCase = build(() => ({
      data: null,
      error: { message: 'boom' },
    }));
    const err = await errorCase.service
      .clear(ownerUser, TARGET, MONTH, 'tds')
      .catch((e) => e);
    expect(statusOf(err)).toBe(500);
    expect(errorOf(err)).toMatchObject({
      error_code: ErrorCode.INTERNAL_SERVER_ERROR,
      message: 'Failed to remove the run override',
    });
    const absent = build(() => ({ data: null, error: null }));
    const notFound = await absent.service
      .clear(ownerUser, TARGET, MONTH, 'tds')
      .catch((e) => e);
    expect(statusOf(notFound)).toBe(404);
    expect(errorOf(notFound)).toMatchObject({
      error_code: ErrorCode.RESOURCE_NOT_FOUND,
      message: 'No member with that id in your company',
    });
  });

  it('answers 500 when the delete fails', async () => {
    const t = build((op) => {
      if (op.table === 'memberships')
        return { data: { id: MEMBERSHIP }, error: null };
      return { data: null, error: { message: 'boom' } };
    });
    const err = await t.service
      .clear(ownerUser, TARGET, MONTH, 'tds')
      .catch((e) => e);
    expect(statusOf(err)).toBe(500);
    expect(errorOf(err)).toMatchObject({
      error_code: ErrorCode.INTERNAL_SERVER_ERROR,
      message: 'Failed to remove the run override',
    });
    expect(t.rpc).not.toHaveBeenCalled();
  });

  it('clears with requireActive false, deletes the exact override row and audits the clear', async () => {
    const t = build((op) => {
      if (op.table === 'memberships')
        return { data: { id: MEMBERSHIP }, error: null };
      if (op.action === 'delete')
        return { data: [{ membership_id: MEMBERSHIP }], error: null };
      return OK;
    });
    const guard = spyGuard();
    await expect(
      t.service.clear(ownerUser, TARGET, MONTH, 'tds'),
    ).resolves.toBeUndefined();
    expect(guard).toHaveBeenCalledWith(t.admin, TENANT, ownerUser, TARGET, {
      requireActive: false,
    });
    const del = t.ops.find((o) => o.action === 'delete');
    expect(del?.ops).toEqual([
      ['eq', 'tenant_id', TENANT],
      ['eq', 'membership_id', MEMBERSHIP],
      ['eq', 'month', MONTH],
      ['eq', 'field', 'tds'],
    ]);
    expect(t.rpc).toHaveBeenCalledWith(
      'write_audit_row',
      expect.objectContaining({
        p_actor: ownerUser.userId,
        p_action: 'payroll.run_override_cleared',
        p_target_user: TARGET,
        p_details: { month: MONTH, field: 'tds' },
      }),
    );
  });
});

describe('PayrollRunController — override targetParam UUID pipe', () => {
  const routeArgs = (handler: string) =>
    (Reflect.getMetadata('__routeArguments__', PayrollRunController, handler) ??
      {}) as Record<
      string,
      { index: number; data?: string; pipes?: unknown[] } | undefined
    >;
  it.each(['saveOverride', 'clearOverride'])(
    '%s binds userId at param index 1 with ParseUUIDPipe',
    (handler) => {
      const entry = routeArgs(handler)[`${RouteParamtypes.PARAM}:1`];
      expect(entry?.index).toBe(1);
      expect(entry?.data).toBe('userId');
      expect(
        entry?.pipes?.some(
          (pipe) => pipe === ParseUUIDPipe || pipe instanceof ParseUUIDPipe,
        ),
      ).toBe(true);
    },
  );
});
