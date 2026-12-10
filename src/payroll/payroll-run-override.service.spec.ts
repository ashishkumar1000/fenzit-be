import { Test, TestingModule } from '@nestjs/testing';
import { HttpException } from '@nestjs/common';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { ErrorCode } from '../common/enums/error-code.enum';
import { Role } from '../common/enums/role.enum';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { PayrollLockService } from './payroll-lock.service';
import { PayrollRunOverrideService } from './payroll-run-override.service';

/**
 * The run-override list and clear surface: the review list the owner reads and
 * the one DELETE behind "Reset". Three things matter here and each has a spec
 * below — a malformed filter is the caller's mistake (422, never a database
 * 500), a locked month refuses the change, and clearing twice is not an error
 * but is not a second audit entry either.
 */

const TENANT = 'tenant-uuid';
const USER_ID = '00000000-0000-4000-8000-0000000000a1';
const MEMBERSHIP = '00000000-0000-4000-8000-0000000000b1';
const MONTH = '2026-11';

const ownerUser: RequestUser = {
  userId: 'owner-uuid',
  tenantId: TENANT,
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'mock-jwt',
};

interface ProbeChain {
  select: () => ProbeChain;
  eq: () => ProbeChain;
  in: () => ProbeChain;
  order: () => ProbeChain;
  maybeSingle: () => Promise<{ data: unknown; error: unknown }>;
}

interface ClearChain {
  delete: () => ClearChain;
  eq: () => ClearChain;
  select: () => Promise<{ data: unknown; error: unknown }>;
}

/** A PostgREST chain that ends in `maybeSingle` — the same shape the service
 *  builds for its membership probe. */
function maybeSingleChain(result: {
  data: unknown;
  error: unknown;
}): ProbeChain {
  const chain: ProbeChain = {
    select: () => chain,
    eq: () => chain,
    in: () => chain,
    order: () => chain,
    maybeSingle: () => Promise.resolve(result),
  };
  return chain;
}

/** A chain that ends in a delete with `.select()` — what `clear` runs. */
function deleteChain(result: { data: unknown; error: unknown }): ClearChain {
  const chain: ClearChain = {
    delete: () => chain,
    eq: () => chain,
    select: () => Promise.resolve(result),
  };
  return chain;
}

describe('PayrollRunOverrideService — filters and clear', () => {
  let service: PayrollRunOverrideService;
  let factory: { createAdmin: jest.Mock };
  let lockService: { isLocked: jest.Mock };

  beforeEach(async () => {
    factory = { createAdmin: jest.fn() };
    lockService = { isLocked: jest.fn(() => Promise.resolve(false)) };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PayrollRunOverrideService,
        { provide: SupabaseClientFactory, useValue: factory },
        { provide: PayrollLockService, useValue: lockService },
      ],
    }).compile();
    service = module.get(PayrollRunOverrideService);
  });

  function statusOf(error: unknown): { status: number; code: string } {
    const response = (error as HttpException).getResponse() as {
      error_code: string;
    };
    return {
      status: (error as HttpException).getStatus(),
      code: response.error_code,
    };
  }

  it('refuses a malformed employee id with 422, before it reaches the database', async () => {
    // memberships.user_id is a uuid column: 'abc' used to reach PostgREST and
    // come back as a 22P02 cast failure, which surfaced as a 500.
    const admin = { from: jest.fn() };
    factory.createAdmin.mockReturnValue(admin);

    await expect(
      service.list(ownerUser, MONTH, { userId: 'abc' }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(statusOf(error)).toEqual({
        status: 422,
        code: ErrorCode.VALIDATION_ERROR,
      });
      return true;
    });
    expect(admin.from).not.toHaveBeenCalled();
  });

  it('refuses an unknown amount type and a malformed month', async () => {
    factory.createAdmin.mockReturnValue({ from: jest.fn() });
    await expect(
      service.list(ownerUser, MONTH, { field: 'esi_employer' }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(statusOf(error).status).toBe(422);
      return true;
    });
    await expect(service.list(ownerUser, '2026-13')).rejects.toSatisfy(
      (error: unknown) => {
        expect(statusOf(error).code).toBe(ErrorCode.VALIDATION_ERROR);
        return true;
      },
    );
  });

  it('reads a foreign employee id as "no override", never another tenant’s row', async () => {
    const probe = maybeSingleChain({ data: null, error: null });
    const admin = { from: jest.fn(() => probe) };
    factory.createAdmin.mockReturnValue(admin);

    await expect(
      service.list(ownerUser, MONTH, { userId: USER_ID }),
    ).resolves.toEqual({ month: MONTH, overrides: [] });
  });

  it('refuses to clear an override in a locked month', async () => {
    lockService.isLocked.mockResolvedValue(true);
    factory.createAdmin.mockReturnValue({ from: jest.fn() });

    await expect(
      service.clear(ownerUser, USER_ID, MONTH, 'pf_employee'),
    ).rejects.toSatisfy((error: unknown) => {
      expect(statusOf(error)).toEqual({
        status: 409,
        code: ErrorCode.PAYROLL_MONTH_LOCKED,
      });
      return true;
    });
  });

  it('clears once and treats a second clear as a successful no-op', async () => {
    const probe = maybeSingleChain({
      data: { id: MEMBERSHIP },
      error: null,
    });
    const firstDelete = deleteChain({
      data: [{ membership_id: MEMBERSHIP }],
      error: null,
    });
    const secondDelete = deleteChain({ data: [], error: null });
    const from = jest
      .fn()
      .mockReturnValueOnce(probe)
      .mockReturnValueOnce(firstDelete)
      .mockReturnValueOnce(probe)
      .mockReturnValueOnce(secondDelete);
    const rpc = jest.fn(() => Promise.resolve({ data: null, error: null }));
    factory.createAdmin.mockReturnValue({ from, rpc });
    // The edit guard reads the employee's record; this spec is about the
    // override row, so the guard is stubbed at the module boundary.
    jest
      .spyOn(
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('../members/write-guard') as {
          assertMayEditPay: (...args: unknown[]) => Promise<void>;
        },
        'assertMayEditPay',
      )
      .mockResolvedValue(undefined);

    await expect(
      service.clear(ownerUser, USER_ID, MONTH, 'pf_employee'),
    ).resolves.toBeUndefined();
    await expect(
      service.clear(ownerUser, USER_ID, MONTH, 'pf_employee'),
    ).resolves.toBeUndefined();
    // One change, one audit entry: the second call removed nothing, so it must
    // not claim an override was cleared.
    expect(rpc).toHaveBeenCalledTimes(1);
  });
});
