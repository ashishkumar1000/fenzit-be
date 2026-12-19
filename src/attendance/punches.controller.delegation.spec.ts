import 'reflect-metadata';
import { PunchesController } from './punches.controller';
import { PunchesService } from './punches.read';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';
import { CAN_KEY } from '../common/decorators/can.decorator';

const PATH_METADATA = 'path';
const METHOD_METADATA = 'method';
const HTTP_CODE_METADATA = '__httpCode__';

const EMPLOYEE_ID = '00000000-0000-4000-8000-0000000000e1';

describe('PunchesController', () => {
  const owner: RequestUser = {
    userId: 'owner-uuid',
    tenantId: 'tenant-uuid',
    role: Role.COMPANY_ADMIN,
    platformAdmin: false,
    rawJwt: 'mock-jwt',
  };

  it('list delegates the user, employee id and range to the punch history read', async () => {
    const listForOwner = jest.fn().mockResolvedValue({ punches: [] });
    const controller = new PunchesController({
      listForOwner,
    } as unknown as PunchesService);

    await expect(
      controller.list(owner, {
        employeeId: EMPLOYEE_ID,
        from: '2026-10-01',
        to: '2026-10-31',
      }),
    ).resolves.toEqual({ punches: [] });
    expect(listForOwner).toHaveBeenCalledWith(
      owner,
      EMPLOYEE_ID,
      '2026-10-01',
      '2026-10-31',
    );
  });

  it('propagates the service range refusal unchanged', async () => {
    const listForOwner = jest
      .fn()
      .mockRejectedValue(new Error('ATTENDANCE_INVALID_RANGE'));
    const controller = new PunchesController({
      listForOwner,
    } as unknown as PunchesService);

    await expect(
      controller.list(owner, {
        employeeId: EMPLOYEE_ID,
        from: '2026-10-31',
        to: '2026-10-01',
      }),
    ).rejects.toThrow('ATTENDANCE_INVALID_RANGE');
  });

  it('is wired as GET attendance/punches, attendance.read, 200', () => {
    const target = PunchesController.prototype.list as object;
    expect(Reflect.getMetadata(PATH_METADATA, PunchesController)).toBe(
      'attendance',
    );
    expect(Reflect.getMetadata(PATH_METADATA, target)).toBe('punches');
    expect(Reflect.getMetadata(METHOD_METADATA, target)).toBe(0);
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, target)).toBe(200);
    expect(Reflect.getMetadata(CAN_KEY, target)).toEqual(['attendance.read']);
  });
});
