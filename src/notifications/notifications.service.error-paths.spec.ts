import { InternalServerErrorException } from '@nestjs/common';
import { NotificationsService } from './notifications.service';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';
import { ErrorCode } from '../common/enums/error-code.enum';

function queryBuilder(result: { count?: number | null; error?: unknown }) {
  const qb: Record<string, jest.Mock> = {};
  for (const m of ['select', 'eq', 'is', 'or', 'in', 'order', 'limit']) {
    qb[m] = jest.fn(() => qb);
  }
  (qb as unknown as { then: unknown }).then = jest.fn(
    (resolve: (v: unknown) => unknown) =>
      resolve({ data: null, error: result.error, count: result.count }),
  );
  return qb;
}

describe('NotificationsService error and count contracts', () => {
  const user: RequestUser = {
    userId: 'user-1',
    tenantId: 'tenant-1',
    role: Role.EMPLOYEE,
    platformAdmin: false,
    rawJwt: 'mock-jwt',
  };

  function build(qb: ReturnType<typeof queryBuilder>) {
    const factory = {
      createAdmin: jest.fn(() => ({ from: jest.fn(() => qb) })),
    };
    return new NotificationsService(
      factory as unknown as SupabaseClientFactory,
    );
  }

  it('maps an unread-count query error to 500 INTERNAL_SERVER_ERROR', async () => {
    const service = build(queryBuilder({ error: { message: 'count failed' } }));

    const error = await service
      .getUnreadCount(user)
      .catch((e: InternalServerErrorException) => e);

    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as InternalServerErrorException).getStatus()).toBe(500);
    expect((error as InternalServerErrorException).getResponse()).toMatchObject(
      {
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to count unread notifications',
      },
    );
  });

  it('returns 0 when the count query returns a null count', async () => {
    const service = build(queryBuilder({ count: null, error: null }));

    await expect(service.getUnreadCount(user)).resolves.toEqual({
      unreadCount: 0,
    });
  });
});
