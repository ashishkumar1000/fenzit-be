import 'reflect-metadata';
import { ForbiddenException } from '@nestjs/common';
import { MonthlyController } from './monthly.controller';
import { MonthlyService } from './monthly';
import { AppModulesService } from '../app-modules/app-modules.service';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';
import { CAN_KEY } from '../common/decorators/can.decorator';
import { Permission } from '../common/permissions/permissions';

const PATH_METADATA = 'path';
const METHOD_METADATA = 'method';
const HTTP_CODE_METADATA = '__httpCode__';

describe('MonthlyController (19-3 monthly + me/monthly)', () => {
  const user: RequestUser = {
    userId: 'employee-uuid',
    tenantId: 'tenant-uuid',
    role: Role.EMPLOYEE,
    platformAdmin: false,
    rawJwt: 'mock-jwt',
  };

  function build(overrides: {
    forOwner?: jest.Mock;
    forMe?: jest.Mock;
    assertEnabled?: jest.Mock;
  }) {
    const monthly = {
      forOwner: overrides.forOwner ?? jest.fn(),
      forMe: overrides.forMe ?? jest.fn(),
    };
    const assertEnabled =
      overrides.assertEnabled ?? jest.fn().mockResolvedValue(undefined);
    const controller = new MonthlyController(
      monthly as unknown as MonthlyService,
      { assertEnabled } as unknown as AppModulesService,
    );
    return { controller, monthly, assertEnabled };
  }

  it('list delegates the range and optional officeId filter', async () => {
    const forOwner = jest.fn().mockResolvedValue({ employees: [] });
    const { controller } = build({ forOwner });

    await expect(
      controller.list(user, {
        from: '2026-10-01',
        to: '2026-10-31',
        officeId: 'office-uuid',
      } as never),
    ).resolves.toEqual({ employees: [] });
    expect(forOwner).toHaveBeenCalledWith(
      user,
      '2026-10-01',
      '2026-10-31',
      'office-uuid',
    );
  });

  it('listMine checks the my_month module then delegates the range', async () => {
    const forMe = jest.fn().mockResolvedValue({ summary: {} });
    const assertEnabled = jest.fn().mockResolvedValue(undefined);
    const { controller } = build({ forMe, assertEnabled });

    await expect(
      controller.listMine(user, { from: '2026-10-01', to: '2026-10-31' }),
    ).resolves.toEqual({ summary: {} });

    expect(assertEnabled).toHaveBeenCalledWith(
      'tenant-uuid',
      'employee-uuid',
      'my_month',
    );
    expect(forMe).toHaveBeenCalledWith(user, '2026-10-01', '2026-10-31');
  });

  it('listMine does not read monthly data when My month is disabled', async () => {
    const forMe = jest.fn();
    const assertEnabled = jest
      .fn()
      .mockRejectedValue(
        new ForbiddenException({ error_code: 'APP_MODULE_DISABLED' }),
      );
    const { controller } = build({ forMe, assertEnabled });

    await expect(
      controller.listMine(user, { from: '2026-10-01', to: '2026-10-31' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(forMe).not.toHaveBeenCalled();
  });

  it.each([
    ['list', 'monthly', 'attendance.read'],
    ['listMine', 'me/monthly', 'attendance.own'],
  ])(
    '%s is GET attendance/%s gated by %s with HttpCode 200',
    (
      handler: keyof MonthlyController,
      path: string,
      permission: Permission,
    ) => {
      const target = MonthlyController.prototype[handler] as object;
      expect(Reflect.getMetadata(PATH_METADATA, MonthlyController)).toBe(
        'attendance',
      );
      expect(Reflect.getMetadata(PATH_METADATA, target)).toBe(path);
      expect(Reflect.getMetadata(METHOD_METADATA, target)).toBe(0);
      expect(Reflect.getMetadata(HTTP_CODE_METADATA, target)).toBe(200);
      expect(Reflect.getMetadata(CAN_KEY, target)).toEqual([permission]);
    },
  );
});
