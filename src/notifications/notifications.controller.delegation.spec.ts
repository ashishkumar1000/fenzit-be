import 'reflect-metadata';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';
import { ANY_MEMBER_KEY } from '../common/decorators/any-member.decorator';
import { CAN_KEY } from '../common/decorators/can.decorator';

const PATH_METADATA = 'path';
const METHOD_METADATA = 'method';
const HTTP_CODE_METADATA = '__httpCode__';

describe('NotificationsController', () => {
  const user: RequestUser = {
    userId: 'user-1',
    tenantId: 'tenant-1',
    role: Role.EMPLOYEE,
    platformAdmin: false,
    rawJwt: 'mock-jwt',
  };

  function controllerWith(service: Partial<NotificationsService>) {
    return new NotificationsController(
      service as unknown as NotificationsService,
    );
  }

  it('listNotifications delegates the user and query', async () => {
    const page = { data: [], nextCursor: null, hasMore: false };
    const listNotifications = jest.fn().mockResolvedValue(page);
    const controller = controllerWith({ listNotifications });
    const query = { cursor: 'abc', limit: 20 } as never;

    await expect(controller.listNotifications(user, query)).resolves.toBe(page);
    expect(listNotifications).toHaveBeenCalledWith(user, query);
  });

  it('getUnreadCount delegates the user', async () => {
    const getUnreadCount = jest.fn().mockResolvedValue({ unreadCount: 3 });
    const controller = controllerWith({ getUnreadCount });

    await expect(controller.getUnreadCount(user)).resolves.toEqual({
      unreadCount: 3,
    });
    expect(getUnreadCount).toHaveBeenCalledWith(user);
  });

  it('markRead delegates the user and dto', async () => {
    const markRead = jest.fn().mockResolvedValue({ markedCount: 1 });
    const controller = controllerWith({ markRead });
    const dto = { ids: ['00000000-0000-0000-0000-000000000001'] };

    await expect(controller.markRead(user, dto)).resolves.toEqual({
      markedCount: 1,
    });
    expect(markRead).toHaveBeenCalledWith(user, dto);
  });

  it('markAllRead delegates the user', async () => {
    const markAllRead = jest.fn().mockResolvedValue({ markedCount: 2 });
    const controller = controllerWith({ markAllRead });

    await expect(controller.markAllRead(user)).resolves.toEqual({
      markedCount: 2,
    });
    expect(markAllRead).toHaveBeenCalledWith(user);
  });

  it('propagates a service failure unchanged', async () => {
    const getUnreadCount = jest
      .fn()
      .mockRejectedValue(new Error('INTERNAL_SERVER_ERROR'));
    const controller = controllerWith({ getUnreadCount });

    await expect(controller.getUnreadCount(user)).rejects.toThrow(
      'INTERNAL_SERVER_ERROR',
    );
  });

  describe('route metadata', () => {
    it('is mounted at notifications and open to any signed-in member', () => {
      expect(Reflect.getMetadata(PATH_METADATA, NotificationsController)).toBe(
        'notifications',
      );
      expect(Reflect.getMetadata(ANY_MEMBER_KEY, NotificationsController)).toBe(
        true,
      );
    });

    it.each([
      // 0 = GET, 1 = POST
      ['listNotifications', '/', 0],
      ['getUnreadCount', 'unread-count', 0],
      ['markRead', 'mark-read', 1],
      ['markAllRead', 'mark-all-read', 1],
    ])(
      '%s is wired as %s with HttpCode 200 and recipient-scoping (no @Can)',
      (
        handler: keyof NotificationsController,
        path: string,
        method: number,
      ) => {
        const proto = NotificationsController.prototype[handler] as object;
        expect(Reflect.getMetadata(PATH_METADATA, proto)).toBe(path);
        expect(Reflect.getMetadata(METHOD_METADATA, proto)).toBe(method);
        expect(Reflect.getMetadata(HTTP_CODE_METADATA, proto)).toBe(200);
        expect(Reflect.getMetadata(CAN_KEY, proto)).toBeUndefined();
      },
    );
  });
});
