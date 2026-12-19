import type { RequestUser } from '../common/interfaces/request-user.interface';
import { AdminConfigController } from './admin-config.controller';
import type { AdminConfigService } from './admin-config.service';
import type { AppRoadblocksConfigDto } from './dto/app-roadblocks-config.dto';

const user: RequestUser = {
  userId: 'admin-1',
  tenantId: null,
  role: null,
  platformAdmin: true,
  rawJwt: 'jwt',
};

describe('AdminConfigController routes', () => {
  let service: { getAppRoadblocks: jest.Mock; saveAppRoadblocks: jest.Mock };
  let controller: AdminConfigController;

  beforeEach(() => {
    service = {
      getAppRoadblocks: jest.fn().mockResolvedValue({}),
      saveAppRoadblocks: jest.fn().mockResolvedValue({}),
    };
    controller = new AdminConfigController(
      service as unknown as AdminConfigService,
    );
  });

  it('reads the stored roadblock config', async () => {
    const view = { android: {}, ios: {}, support: {}, app: {} };
    service.getAppRoadblocks.mockResolvedValue(view);

    await expect(controller.getAppRoadblocks()).resolves.toBe(view);
  });

  it('passes the acting admin and body to the save', async () => {
    const dto = {
      android: {
        minVersion: '1.4.2',
        message: 'm',
        storeUrl: 'https://play.google.com/store/apps/details?id=com.fenzit',
      },
      ios: {
        minVersion: '1.0.0',
        message: 'm',
        storeUrl: 'https://apps.apple.com/app/id1',
      },
      support: { email: 'help@fenzit.com', phone: '+919999900000' },
    } as AppRoadblocksConfigDto;
    const view = { android: { minVersion: '1.4.2' } };
    service.saveAppRoadblocks.mockResolvedValue(view);

    await expect(controller.saveAppRoadblocks(user, dto)).resolves.toBe(view);
    expect(service.saveAppRoadblocks).toHaveBeenCalledWith(user.userId, dto);
  });
});
