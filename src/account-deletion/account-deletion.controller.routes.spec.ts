import 'reflect-metadata';
import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ANY_MEMBER_KEY } from '../common/decorators/any-member.decorator';
import { CAN_KEY } from '../common/decorators/can.decorator';
import { IS_PUBLIC_KEY } from '../common/decorators/public.decorator';
import { Role } from '../common/enums/role.enum';
import { PermissionsGuard } from '../common/guards/permissions.guard';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { AccountDeletionController } from './account-deletion.controller';
import type { AccountDeletionService } from './account-deletion.service';

const user: RequestUser = {
  userId: 'user-1',
  tenantId: null,
  role: null,
  platformAdmin: false,
  rawJwt: 'jwt',
};

function userWith(role: Role | null): RequestUser {
  return {
    userId: '11111111-1111-4111-8111-111111111111',
    tenantId: role === null ? null : '22222222-2222-4222-8222-222222222222',
    role,
    platformAdmin: role === Role.PLATFORM_ADMIN,
    rawJwt: 'jwt',
  };
}

function guardDecision(
  handler: object,
  caller: RequestUser | undefined,
): 'allow' | 'deny' {
  const guard = new PermissionsGuard(new Reflector());
  const context = {
    switchToHttp: () => ({ getRequest: () => ({ user: caller }) }),
    getHandler: () => handler,
    getClass: () => AccountDeletionController,
  } as unknown as ExecutionContext;
  try {
    return guard.canActivate(context) ? 'allow' : 'deny';
  } catch {
    return 'deny';
  }
}

const handlers = Object.getOwnPropertyNames(
  AccountDeletionController.prototype,
).filter((name) => name !== 'constructor');

function handlerOf(name: string): object {
  return AccountDeletionController.prototype[
    name as keyof AccountDeletionController
  ] as unknown as object;
}

describe('AccountDeletionController routes', () => {
  let service: { request: jest.Mock; requestForSignedIn: jest.Mock };
  let controller: AccountDeletionController;

  beforeEach(() => {
    service = {
      request: jest.fn().mockResolvedValue('received'),
      requestForSignedIn: jest.fn().mockResolvedValue('received'),
    };
    controller = new AccountDeletionController(
      service as unknown as AccountDeletionService,
    );
  });

  it('lists the handlers this spec knows, so a new route cannot skip the checks', () => {
    expect(handlers.sort()).toEqual(['request', 'requestForSignedIn']);
  });

  it('marks the signed-in route as any-member, never public or permissioned', () => {
    const handler = handlerOf('requestForSignedIn');
    expect(Reflect.getMetadata(ANY_MEMBER_KEY, handler)).toBe(true);
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBeUndefined();
    expect(Reflect.getMetadata(CAN_KEY, handler)).toBeUndefined();
  });

  it('marks the public OTP route as public, never any-member or permissioned', () => {
    const handler = handlerOf('request');
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBe(true);
    expect(Reflect.getMetadata(ANY_MEMBER_KEY, handler)).toBeUndefined();
    expect(Reflect.getMetadata(CAN_KEY, handler)).toBeUndefined();
  });

  it('allows the signed-in route for every authenticated member context', () => {
    const handler = handlerOf('requestForSignedIn');
    for (const caller of [
      userWith(Role.COMPANY_ADMIN),
      userWith(Role.EMPLOYEE),
      userWith(Role.VIEWER),
      userWith(Role.PLATFORM_ADMIN),
      userWith(null),
    ]) {
      expect(guardDecision(handler, caller)).toBe('allow');
    }
  });

  it('allows the public OTP route without an authenticated user', () => {
    const handler = handlerOf('request');
    for (const caller of [
      undefined,
      userWith(Role.COMPANY_ADMIN),
      userWith(Role.EMPLOYEE),
      userWith(Role.PLATFORM_ADMIN),
    ]) {
      expect(guardDecision(handler, caller)).toBe('allow');
    }
  });

  it('files the signed-in request and wraps the message', async () => {
    await expect(controller.requestForSignedIn(user)).resolves.toEqual({
      message: 'received',
    });
    expect(service.requestForSignedIn).toHaveBeenCalledWith(user);
  });

  it('forwards the public OTP proof and wraps the same answer', async () => {
    const dto = { otpSessionId: 'session-1', otpCode: '123456' };

    await expect(controller.request(dto)).resolves.toEqual({
      message: 'received',
    });
    expect(service.request).toHaveBeenCalledWith(dto);
  });
});
