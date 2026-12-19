import 'reflect-metadata';
import { DayStatusesController } from './day-statuses.controller';
import { DayStatusesService } from './day-status.read';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';
import { CAN_KEY } from '../common/decorators/can.decorator';
import { Permission } from '../common/permissions/permissions';

const PATH_METADATA = 'path';
const METHOD_METADATA = 'method';
const HTTP_CODE_METADATA = '__httpCode__';

const EMPLOYEE_ID = '00000000-0000-4000-8000-0000000000e1';

describe('DayStatusesController', () => {
  const user: RequestUser = {
    userId: 'owner-uuid',
    tenantId: 'tenant-uuid',
    role: Role.EMPLOYEE,
    platformAdmin: false,
    rawJwt: 'mock-jwt',
  };

  function controllerWith(service: Partial<DayStatusesService>) {
    return new DayStatusesController(service as unknown as DayStatusesService);
  }

  it('list delegates the user, employee id and range', async () => {
    const listForOwner = jest.fn().mockResolvedValue({ days: [] });
    const controller = controllerWith({ listForOwner });

    await expect(
      controller.list(user, {
        employeeId: EMPLOYEE_ID,
        from: '2026-10-01',
        to: '2026-10-31',
      }),
    ).resolves.toEqual({ days: [] });
    expect(listForOwner).toHaveBeenCalledWith(
      user,
      EMPLOYEE_ID,
      '2026-10-01',
      '2026-10-31',
    );
  });

  it('listMine delegates the user and range (identity from the JWT)', async () => {
    const listMine = jest.fn().mockResolvedValue({ days: [] });
    const controller = controllerWith({ listMine });

    await expect(
      controller.listMine(user, { from: '2026-10-01', to: '2026-10-02' }),
    ).resolves.toEqual({ days: [] });
    expect(listMine).toHaveBeenCalledWith(user, '2026-10-01', '2026-10-02');
  });

  it.each([
    ['list', 'day-statuses', 'attendance.read'],
    ['listMine', 'me/day-statuses', 'attendance.own'],
  ])(
    '%s is GET attendance/%s gated by %s with HttpCode 200',
    (
      handler: keyof DayStatusesController,
      path: string,
      permission: Permission,
    ) => {
      const target = DayStatusesController.prototype[handler] as object;
      expect(Reflect.getMetadata(PATH_METADATA, DayStatusesController)).toBe(
        'attendance',
      );
      expect(Reflect.getMetadata(PATH_METADATA, target)).toBe(path);
      expect(Reflect.getMetadata(METHOD_METADATA, target)).toBe(0);
      expect(Reflect.getMetadata(HTTP_CODE_METADATA, target)).toBe(200);
      expect(Reflect.getMetadata(CAN_KEY, target)).toEqual([permission]);
    },
  );
});
