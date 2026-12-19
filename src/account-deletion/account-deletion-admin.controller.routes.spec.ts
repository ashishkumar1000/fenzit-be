import 'reflect-metadata';
import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ANY_MEMBER_KEY } from '../common/decorators/any-member.decorator';
import { CAN_KEY } from '../common/decorators/can.decorator';
import { IS_PUBLIC_KEY } from '../common/decorators/public.decorator';
import { Role } from '../common/enums/role.enum';
import { PermissionsGuard } from '../common/guards/permissions.guard';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { AccountDeletionAdminController } from './account-deletion-admin.controller';
import type { AccountDeletionAdminService } from './account-deletion-admin.service';

const admin: RequestUser = {
  userId: 'admin-1',
  tenantId: null,
  role: Role.PLATFORM_ADMIN,
  platformAdmin: true,
  rawJwt: 'jwt',
};

const REQUIRED: Record<'list' | 'resolve', string[]> = {
  list: ['user.manage'],
  resolve: ['user.manage'],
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
  user: RequestUser | undefined,
): 'allow' | 'deny' {
  const guard = new PermissionsGuard(new Reflector());
  const context = {
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
    getHandler: () => handler,
    getClass: () => AccountDeletionAdminController,
  } as unknown as ExecutionContext;
  try {
    return guard.canActivate(context) ? 'allow' : 'deny';
  } catch {
    return 'deny';
  }
}

const handlers = Object.getOwnPropertyNames(
  AccountDeletionAdminController.prototype,
).filter((name) => name !== 'constructor');

function handlerOf(name: string): object {
  return AccountDeletionAdminController.prototype[
    name as keyof AccountDeletionAdminController
  ] as unknown as object;
}

describe('AccountDeletionAdminController routes', () => {
  let service: { list: jest.Mock; resolve: jest.Mock };
  let controller: AccountDeletionAdminController;

  beforeEach(() => {
    service = {
      list: jest.fn().mockResolvedValue([]),
      resolve: jest.fn().mockResolvedValue({}),
    };
    controller = new AccountDeletionAdminController(
      service as unknown as AccountDeletionAdminService,
    );
  });

  it('lists the handlers this spec knows, so a new route cannot skip the table', () => {
    expect(handlers.sort()).toEqual(Object.keys(REQUIRED).sort());
  });

  it.each(Object.entries(REQUIRED))(
    '%s needs exactly user.manage',
    (name, permissions) => {
      expect(Reflect.getMetadata(CAN_KEY, handlerOf(name))).toEqual(
        permissions,
      );
    },
  );

  it.each(handlers)(
    '%s is never public or any-member, so the guard cannot be bypassed',
    (name) => {
      const handler = handlerOf(name);
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBeUndefined();
      expect(Reflect.getMetadata(ANY_MEMBER_KEY, handler)).toBeUndefined();
    },
  );

  it.each(handlers)(
    '%s allows platform-admin staff with no company',
    (name) => {
      expect(guardDecision(handlerOf(name), admin)).toBe('allow');
    },
  );

  it.each(handlers)('%s refuses every non-staff caller', (name) => {
    const handler = handlerOf(name);
    for (const caller of [
      userWith(Role.COMPANY_ADMIN),
      userWith(Role.EMPLOYEE),
      userWith(Role.VIEWER),
      userWith(null),
      undefined,
    ]) {
      expect(guardDecision(handler, caller)).toBe('deny');
    }
  });

  it('forwards the optional queue status', async () => {
    const rows = [{ id: 'request-1' }];
    service.list.mockResolvedValue(rows);

    await expect(controller.list({ status: 'completed' })).resolves.toBe(rows);
    await controller.list({});
    expect(service.list).toHaveBeenNthCalledWith(1, 'completed');
    expect(service.list).toHaveBeenNthCalledWith(2, undefined);
  });

  it('forwards the admin, request id and resolve action', async () => {
    const result = { id: 'request-1', status: 'rejected' };
    service.resolve.mockResolvedValue(result);

    await expect(
      controller.resolve(admin, 'request-1', { action: 'reject' }),
    ).resolves.toBe(result);
    expect(service.resolve).toHaveBeenCalledWith(admin, 'request-1', 'reject');
  });
});
