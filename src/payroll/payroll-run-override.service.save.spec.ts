import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { ErrorCode } from '../common/enums/error-code.enum';
import { Role } from '../common/enums/role.enum';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { PayrollLockService } from './payroll-lock.service';
import { PayrollRunOverrideService } from './payroll-run-override.service';
/**
 * The override save path: validation, employer-liability acknowledgment,
 * locked-month refusal, membership lookup error/404, the pay-edit guard,
 * upsert error and audit.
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
const dto = {
  month: MONTH,
  field: 'tds',
  amount: '12000',
  acknowledgedLiability: true,
};
interface Op {
  table: string;
  action: string;
  payload?: unknown;
  options?: unknown;
  ops: unknown[][];
  selectStr: string;
  terminal?: string;
}
interface Outcome {
  data: unknown;
  error: unknown;
}
const OK: Outcome = { data: null, error: null };
function build(handler: (op: Op) => Outcome, locked = false) {
  const ops: Op[] = [];
  const from = jest.fn((table: string) => {
    const op: Op = { table, action: 'select', ops: [], selectStr: '' };
    ops.push(op);
    const b: Record<string, jest.Mock> = {};
    for (const m of ['eq', 'in', 'order'])
      b[m] = jest.fn((...args: unknown[]) => {
        op.ops.push([m, ...args]);
        return b;
      });
    b['select'] = jest.fn((s = '') => {
      op.selectStr = s;
      return b;
    });
    b['delete'] = jest.fn(() => {
      op.action = 'delete';
      return b;
    });
    b['upsert'] = jest.fn((payload: unknown, options: unknown) => {
      op.action = 'upsert';
      op.payload = payload;
      op.options = options;
      return b;
    });
    b['then'] = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
      Promise.resolve(handler(op)).then(res, rej);
    b['maybeSingle'] = jest.fn(() =>
      Promise.resolve(handler({ ...op, terminal: 'maybeSingle' })),
    );
    b['single'] = jest.fn(() =>
      Promise.resolve(handler({ ...op, terminal: 'single' })),
    );
    return b;
  });
  const rpc = jest.fn(() => Promise.resolve(OK));
  const admin = { from, rpc };
  const lockService = { isLocked: jest.fn(() => Promise.resolve(locked)) };
  const service = new PayrollRunOverrideService(
    { createAdmin: () => admin } as unknown as SupabaseClientFactory,
    lockService as unknown as PayrollLockService,
  );
  return { service, lockService, ops, rpc, admin };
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
describe('PayrollRunOverrideService.save', () => {
  beforeEach(() => {
    spyGuard();
  });
  afterEach(() => jest.restoreAllMocks());
  it.each([
    [
      'a malformed month',
      { month: '2026-13' },
      'month must be a real month written as YYYY-MM',
    ],
    [
      'an unknown field',
      { field: 'esi_employer' },
      'field must be pf_employee, esi_employee or tds',
    ],
    [
      'a missing liability acknowledgment',
      { acknowledgedLiability: false },
      'an override needs the employer-liability acknowledgment — the run pays this amount and the employer carries the statutory exposure',
    ],
  ])(
    'refuses %s with 422 and the pinned message before reading lock or DB',
    async (_l, patch, message) => {
      const t = build(() => {
        throw new Error('no database read expected');
      });
      const err = await t.service
        .save(ownerUser, TARGET, { ...dto, ...patch })
        .catch((e) => e);
      expect(statusOf(err)).toBe(422);
      expect(errorOf(err)).toEqual({
        error_code: ErrorCode.VALIDATION_ERROR,
        message,
      });
      expect(t.lockService.isLocked).not.toHaveBeenCalled();
    },
  );
  it('returns 400 with the pinned payload when the caller has no company', async () => {
    const t = build(() => OK);
    const err = await t.service
      .save({ ...ownerUser, tenantId: '' }, TARGET, dto)
      .catch((e) => e);
    expect(statusOf(err)).toBe(400);
    expect(errorOf(err)).toEqual({
      error_code: ErrorCode.VALIDATION_ERROR,
      message: 'Company setup required before using payroll',
    });
  });
  it('refuses a locked month with 409 before looking up the member', async () => {
    const t = build(() => {
      throw new Error('no member read expected');
    }, true);
    const err = await t.service.save(ownerUser, TARGET, dto).catch((e) => e);
    expect(statusOf(err)).toBe(409);
    expect(errorOf(err)).toMatchObject({
      error_code: ErrorCode.PAYROLL_MONTH_LOCKED,
    });
  });
  it('answers 500 when the membership lookup errors and 404 when absent', async () => {
    const probeError = build(() => ({
      data: null,
      error: { message: 'boom' },
    }));
    const err = await probeError.service
      .save(ownerUser, TARGET, dto)
      .catch((e) => e);
    expect(statusOf(err)).toBe(500);
    expect(errorOf(err)).toMatchObject({
      message: 'Failed to save the run override',
    });
    const missing = build(() => ({ data: null, error: null }));
    const notFound = await missing.service
      .save(ownerUser, TARGET, dto)
      .catch((e) => e);
    expect(statusOf(notFound)).toBe(404);
    expect(errorOf(notFound)).toMatchObject({
      error_code: ErrorCode.RESOURCE_NOT_FOUND,
    });
  });
  it('propagates the pay-edit guard refusal and never upserts', async () => {
    const t = build((op) => {
      if (op.table === 'memberships')
        return { data: { id: MEMBERSHIP }, error: null };
      throw new Error('no upsert expected');
    });
    const guard = spyGuard().mockRejectedValueOnce(new Error('not allowed'));
    await expect(t.service.save(ownerUser, TARGET, dto)).rejects.toThrow(
      'not allowed',
    );
    expect(guard).toHaveBeenCalledWith(t.admin, TENANT, ownerUser, TARGET, {
      requireActive: true,
    });
    expect(t.ops.some((o) => o.action === 'upsert')).toBe(false);
  });
  it('answers 500 when the upsert fails and writes no audit row', async () => {
    const t = build((op) => {
      if (op.table === 'memberships')
        return { data: { id: MEMBERSHIP }, error: null };
      return { data: null, error: { message: 'boom' } };
    });
    const err = await t.service.save(ownerUser, TARGET, dto).catch((e) => e);
    expect(statusOf(err)).toBe(500);
    expect(errorOf(err)).toMatchObject({
      message: 'Failed to save the run override',
    });
    expect(t.rpc).not.toHaveBeenCalled();
  });
  it('normalises the amount, upserts on the natural key, audits and returns the stored view', async () => {
    const t = build((op) => {
      if (op.table === 'memberships')
        return { data: { id: MEMBERSHIP }, error: null };
      if (op.action === 'upsert')
        return {
          data: {
            month: MONTH,
            field: 'tds',
            amount: 12000,
            updated_at: '2026-11-18T10:00:00.000Z',
          },
          error: null,
        };
      throw new Error(`unexpected ${op.table}`);
    });
    await expect(t.service.save(ownerUser, TARGET, dto)).resolves.toEqual({
      month: MONTH,
      field: 'tds',
      amount: '12000.00',
      updatedAt: '2026-11-18T10:00:00.000Z',
    });
    const upsert = t.ops.find((o) => o.action === 'upsert');
    expect(upsert?.payload).toMatchObject({
      tenant_id: TENANT,
      membership_id: MEMBERSHIP,
      month: MONTH,
      field: 'tds',
      amount: '12000.00',
      acknowledged: true,
      created_by: ownerUser.userId,
    });
    expect(upsert?.options).toEqual({
      onConflict: 'tenant_id,membership_id,month,field',
    });
    expect(t.rpc).toHaveBeenCalledWith(
      'write_audit_row',
      expect.objectContaining({
        p_actor: ownerUser.userId,
        p_action: 'payroll.run_override_set',
        p_target_user: TARGET,
        p_details: { month: MONTH, field: 'tds', amount: '12000.00' },
      }),
    );
  });
});
