import 'reflect-metadata';
import { ConflictException } from '@nestjs/common';
import { LeaveTypesController } from './leave-types.controller';
import { LeaveTypesService } from './leave-types.service';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';
import { CAN_KEY } from '../common/decorators/can.decorator';

const PATH_METADATA = 'path';
const METHOD_METADATA = 'method';
const HTTP_CODE_METADATA = '__httpCode__';

const TYPE_ID = '00000000-0000-4000-8000-0000000000e1';

describe('LeaveTypesController (23-13)', () => {
  const owner: RequestUser = {
    userId: 'owner-uuid',
    tenantId: 'tenant-uuid',
    role: Role.COMPANY_ADMIN,
    platformAdmin: false,
    rawJwt: 'mock-jwt',
  };

  function controllerWith(service: Partial<LeaveTypesService>) {
    return new LeaveTypesController(service as unknown as LeaveTypesService);
  }

  it('list delegates to the service and returns its catalog', async () => {
    const list = jest.fn().mockResolvedValue([]);
    const controller = controllerWith({ list });

    await expect(controller.list(owner)).resolves.toEqual([]);
    expect(list).toHaveBeenCalledWith(owner);
  });

  it('patchValues delegates the user, type id and dto', async () => {
    const patchValues = jest.fn().mockResolvedValue({ id: TYPE_ID });
    const controller = controllerWith({ patchValues });
    const dto = { enabled: false } as never;

    await expect(controller.patchValues(owner, TYPE_ID, dto)).resolves.toEqual({
      id: TYPE_ID,
    });
    expect(patchValues).toHaveBeenCalledWith(owner, TYPE_ID, dto);
  });

  it('propagates a legacy-type refusal unchanged', async () => {
    const patchValues = jest.fn().mockRejectedValue(
      new ConflictException({
        error_code: 'LEAVE_TYPE_NOT_CONFIGURABLE',
      }),
    );
    const controller = controllerWith({ patchValues });

    await expect(
      controller.patchValues(owner, TYPE_ID, {} as never),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('is wired as GET/PATCH attendance/leave/types gated by leave.types', () => {
    expect(Reflect.getMetadata(PATH_METADATA, LeaveTypesController)).toBe(
      'attendance/leave/types',
    );
    const listTarget = LeaveTypesController.prototype.list as object;
    expect(Reflect.getMetadata(PATH_METADATA, listTarget)).toBe('/');
    expect(Reflect.getMetadata(METHOD_METADATA, listTarget)).toBe(0);
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, listTarget)).toBe(200);
    expect(Reflect.getMetadata(CAN_KEY, listTarget)).toEqual(['leave.types']);

    const patchTarget = LeaveTypesController.prototype.patchValues as object;
    expect(Reflect.getMetadata(PATH_METADATA, patchTarget)).toBe(':id');
    expect(Reflect.getMetadata(METHOD_METADATA, patchTarget)).toBe(4);
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, patchTarget)).toBe(200);
    expect(Reflect.getMetadata(CAN_KEY, patchTarget)).toEqual(['leave.types']);
  });
});
