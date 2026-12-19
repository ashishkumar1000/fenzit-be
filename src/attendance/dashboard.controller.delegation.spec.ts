import 'reflect-metadata';
import { DashboardController } from './dashboard.controller';
import { DashboardService } from './dashboard';
import { AttendanceTrendService } from './trend';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';
import { CAN_KEY } from '../common/decorators/can.decorator';
import { Permission } from '../common/permissions/permissions';

const PATH_METADATA = 'path';
const METHOD_METADATA = 'method';
const HTTP_CODE_METADATA = '__httpCode__';

describe('DashboardController (19-2 dashboard + trend)', () => {
  const owner: RequestUser = {
    userId: 'owner-uuid',
    tenantId: 'tenant-uuid',
    role: Role.COMPANY_ADMIN,
    platformAdmin: false,
    rawJwt: 'mock-jwt',
  };

  function build(services: { today?: jest.Mock; trend?: jest.Mock }) {
    const dashboard = {
      today: services.today ?? jest.fn(),
    } as unknown as DashboardService;
    const trendService = {
      trend: services.trend ?? jest.fn(),
    } as unknown as AttendanceTrendService;
    return new DashboardController(dashboard, trendService);
  }

  it('today delegates the user and optional officeId filter', async () => {
    const today = jest.fn().mockResolvedValue({ counts: {} });
    const controller = build({ today });

    await expect(
      controller.today(owner, { officeId: 'office-uuid' }),
    ).resolves.toEqual({ counts: {} });
    await controller.today(owner, {});

    expect(today).toHaveBeenNthCalledWith(1, owner, 'office-uuid');
    expect(today).toHaveBeenNthCalledWith(2, owner, undefined);
  });

  it('trend delegates the user and the validated range ends', async () => {
    const trend = jest.fn().mockResolvedValue({ days: [] });
    const controller = build({ trend });

    await expect(
      controller.trend(owner, { from: '2026-10-23', to: '2026-11-21' }),
    ).resolves.toEqual({ days: [] });

    expect(trend).toHaveBeenCalledWith(owner, '2026-10-23', '2026-11-21');
  });

  it('propagates the service validation refusal unchanged', async () => {
    const trend = jest
      .fn()
      .mockRejectedValue(new Error('ATTENDANCE_INVALID_RANGE'));
    const controller = build({ trend });

    await expect(
      controller.trend(owner, { from: '2026-11-21', to: '2026-10-23' }),
    ).rejects.toThrow('ATTENDANCE_INVALID_RANGE');
  });

  describe('route metadata', () => {
    it('is mounted at attendance', () => {
      expect(Reflect.getMetadata(PATH_METADATA, DashboardController)).toBe(
        'attendance',
      );
    });

    it.each([
      // 0 = GET
      ['today', 'dashboard', 0],
      ['trend', 'trend', 0],
    ])(
      '%s is wired as %s',
      (handler: keyof DashboardController, path: string, method: number) => {
        const proto = DashboardController.prototype[handler] as object;
        expect(Reflect.getMetadata(PATH_METADATA, proto)).toBe(path);
        expect(Reflect.getMetadata(METHOD_METADATA, proto)).toBe(method);
        expect(Reflect.getMetadata(HTTP_CODE_METADATA, proto)).toBe(200);
      },
    );

    it.each(['today', 'trend'])(
      '%s is gated by attendance.read',
      (handler: keyof DashboardController) => {
        const needed = Reflect.getMetadata(
          CAN_KEY,
          DashboardController.prototype[handler] as object,
        ) as Permission[];
        expect(needed).toEqual(['attendance.read']);
      },
    );
  });
});
