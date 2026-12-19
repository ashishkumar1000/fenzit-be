import {
  ExecutionContext,
  HttpException,
  HttpStatus,
  InternalServerErrorException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ErrorCode } from '../enums/error-code.enum';
import { Role } from '../enums/role.enum';
import {
  SUBSCRIPTION_EXPIRED_MESSAGE,
  SubscriptionExpiryGuard,
} from './subscription-expiry.guard';

const TENANT_ID = '22222222-2222-4222-8222-222222222222';
const EXPIRED = '2020-01-01T00:00:00.000Z';
const FUTURE = '2999-01-01T00:00:00.000Z';

/** Builds a guard whose tenants read returns the given validity_until. */
function makeGuard(
  validityUntil: string | null,
  opts: { exempt?: boolean; error?: unknown } = {},
) {
  const maybeSingle = jest.fn().mockResolvedValue({
    data: { validity_until: validityUntil },
    error: opts.error ?? null,
  });
  const eq = jest.fn().mockReturnValue({ maybeSingle });
  const select = jest.fn().mockReturnValue({ eq });
  const from = jest.fn().mockReturnValue({ select });
  const factory = { createAdmin: jest.fn().mockReturnValue({ from }) };
  const reflector = {
    getAllAndOverride: jest.fn().mockReturnValue(opts.exempt ?? false),
  } as unknown as Reflector;
  const guard = new SubscriptionExpiryGuard(reflector, factory as never);
  return { guard, from };
}

/** An HTTP request context for the given method and role in the tenant. */
function companyRequest(
  method: string,
  role: Role = Role.COMPANY_ADMIN,
  platformAdmin = false,
): ExecutionContext {
  const request = {
    method,
    user: {
      userId: '11111111-1111-4111-8111-111111111111',
      tenantId: TENANT_ID,
      role,
      platformAdmin,
    },
  };
  return {
    switchToHttp: () => ({ getRequest: () => request }),
    getHandler: () => undefined,
    getClass: () => undefined,
  } as unknown as ExecutionContext;
}

/** An HTTP request context: an owner's POST in the given tenant. */
function ownerPost(): ExecutionContext {
  return companyRequest('POST');
}

/** The 402 a refused write must carry, with the documented code + message. */
async function expectPaymentRequired(context: ExecutionContext) {
  const { guard } = makeGuard(EXPIRED);
  const error = await guard.canActivate(context).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(HttpException);
  expect((error as HttpException).getStatus()).toBe(
    HttpStatus.PAYMENT_REQUIRED,
  );
  expect((error as HttpException).getResponse()).toEqual({
    error_code: ErrorCode.SUBSCRIPTION_EXPIRED,
    message: SUBSCRIPTION_EXPIRED_MESSAGE,
  });
}

describe('SubscriptionExpiryGuard', () => {
  it('refuses an owner write with 500 when the expiry date cannot be read', async () => {
    const { guard } = makeGuard('not-a-date');

    await expect(guard.canActivate(ownerPost())).rejects.toBeInstanceOf(
      InternalServerErrorException,
    );
  });

  it('refuses an owner write with 402 once the expiry date has passed', async () => {
    const { guard } = makeGuard(EXPIRED);

    const error = await guard.canActivate(ownerPost()).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(
      HttpStatus.PAYMENT_REQUIRED,
    );
  });

  it('refuses an owner PATCH and DELETE with 402 once expired', async () => {
    await expectPaymentRequired(companyRequest('PATCH'));
    await expectPaymentRequired(companyRequest('DELETE'));
    await expectPaymentRequired(companyRequest('PUT'));
  });

  it('lets an owner write through while the expiry date is in the future', async () => {
    const { guard } = makeGuard(FUTURE);

    await expect(guard.canActivate(ownerPost())).resolves.toBe(true);
  });

  it('lets an owner GET through inside an expired company, without reading the company', async () => {
    const { guard, from } = makeGuard(EXPIRED);

    await expect(guard.canActivate(companyRequest('GET'))).resolves.toBe(true);
    expect(from).not.toHaveBeenCalled();
  });

  it('lets an owner HEAD/OPTIONS through inside an expired company', async () => {
    const { guard, from } = makeGuard(EXPIRED);

    await expect(guard.canActivate(companyRequest('HEAD'))).resolves.toBe(true);
    await expect(guard.canActivate(companyRequest('OPTIONS'))).resolves.toBe(
      true,
    );
    expect(from).not.toHaveBeenCalled();
  });

  it('lets an employee POST through inside an expired company', async () => {
    const { guard, from } = makeGuard(EXPIRED);

    await expect(
      guard.canActivate(companyRequest('POST', Role.EMPLOYEE)),
    ).resolves.toBe(true);
    // Staff are never blocked, so their write needs no subscription read.
    expect(from).not.toHaveBeenCalled();
  });

  it('lets a viewer POST through inside an expired company', async () => {
    const { guard } = makeGuard(EXPIRED);

    await expect(
      guard.canActivate(companyRequest('POST', Role.VIEWER)),
    ).resolves.toBe(true);
  });

  it('lets a platform admin write through inside an expired company', async () => {
    const { guard } = makeGuard(EXPIRED);

    await expect(
      guard.canActivate(companyRequest('POST', Role.PLATFORM_ADMIN, true)),
    ).resolves.toBe(true);
  });

  it('lets an owner write through when the company has no end date', async () => {
    const { guard } = makeGuard(null);

    await expect(guard.canActivate(ownerPost())).resolves.toBe(true);
  });

  it('lets an expiry-exempt route through for an owner write without reading the company', async () => {
    const { guard, from } = makeGuard(EXPIRED, { exempt: true });

    await expect(guard.canActivate(ownerPost())).resolves.toBe(true);
    expect(from).not.toHaveBeenCalled();
  });

  it('refuses an owner write with 500 when the subscription lookup errors', async () => {
    const { guard } = makeGuard(EXPIRED, { error: { message: 'down' } });

    const error = await guard.canActivate(ownerPost()).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as InternalServerErrorException).getResponse()).toMatchObject(
      {
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Could not check your subscription',
      },
    );
  });

  it('lets a user-less public request through without a subscription read', async () => {
    const { guard, from } = makeGuard(EXPIRED);
    const context = {
      switchToHttp: () => ({
        getRequest: () => ({ method: 'POST' }),
      }),
      getHandler: () => undefined,
      getClass: () => undefined,
    } as unknown as ExecutionContext;

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(from).not.toHaveBeenCalled();
  });
});
