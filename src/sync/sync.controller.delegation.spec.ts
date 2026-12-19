import 'reflect-metadata';
import { SyncController } from './sync.controller';
import { SyncService } from './sync.service';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';
import { CAN_KEY } from '../common/decorators/can.decorator';

const PATH_METADATA = 'path';
const METHOD_METADATA = 'method';
const HTTP_CODE_METADATA = '__httpCode__';

describe('SyncController', () => {
  const user: RequestUser = {
    userId: 'tech-1',
    tenantId: 'tenant-1',
    role: Role.EMPLOYEE,
    platformAdmin: false,
    rawJwt: 'mock-jwt',
  };

  it('sync delegates the user and lastSyncedAt to the sync service', async () => {
    const response = { jobs: [], serverTime: '2026-10-02T00:00:00.000Z' };
    const sync = jest.fn().mockResolvedValue(response);
    const controller = new SyncController({ sync } as unknown as SyncService);

    await expect(
      controller.sync(user, { lastSyncedAt: '2026-10-01T00:00:00.000Z' }),
    ).resolves.toBe(response);
    expect(sync).toHaveBeenCalledWith(user, '2026-10-01T00:00:00.000Z');
  });

  it('sync passes undefined for an initial sync without lastSyncedAt', async () => {
    const response = { jobs: [], serverTime: '2026-10-02T00:00:00.000Z' };
    const sync = jest.fn().mockResolvedValue(response);
    const controller = new SyncController({ sync } as unknown as SyncService);

    await controller.sync(user, {});

    expect(sync).toHaveBeenCalledWith(user, undefined);
  });

  it('propagates a service failure unchanged', async () => {
    const sync = jest
      .fn()
      .mockRejectedValue(new Error('INTERNAL_SERVER_ERROR'));
    const controller = new SyncController({ sync } as unknown as SyncService);

    await expect(
      controller.sync(user, { lastSyncedAt: '2026-10-01T00:00:00.000Z' }),
    ).rejects.toThrow('INTERNAL_SERVER_ERROR');
  });

  it('is wired as POST sync gated by job.sync with HttpCode 200', () => {
    const target = SyncController.prototype.sync as object;
    expect(Reflect.getMetadata(PATH_METADATA, SyncController)).toBe('sync');
    expect(Reflect.getMetadata(PATH_METADATA, target)).toBe('/');
    expect(Reflect.getMetadata(METHOD_METADATA, target)).toBe(1);
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, target)).toBe(200);
    expect(Reflect.getMetadata(CAN_KEY, target)).toEqual(['job.sync']);
  });
});
