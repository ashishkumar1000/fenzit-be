import 'reflect-metadata';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { PayrollComponentsController } from './payroll-components.controller';
import type { PayrollComponentsService } from './payroll-components.service';

/**
 * PayrollComponentsController delegation: list, create and update pass the
 * current user plus body/uuid straight through to the components service.
 */
const user: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-1',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

describe('PayrollComponentsController', () => {
  it('delegates list, create and update to the service', async () => {
    const service = {
      list: jest.fn().mockResolvedValue(['component']),
      create: jest.fn().mockResolvedValue('created'),
      update: jest.fn().mockResolvedValue('updated'),
    };
    const controller = new PayrollComponentsController(
      service as unknown as PayrollComponentsService,
    );
    const createDto = { name: 'Basic', isBasic: true };
    const updateDto = { name: 'Basic Pay' };

    await expect(controller.list(user)).resolves.toEqual(['component']);
    await expect(controller.create(user, createDto as never)).resolves.toBe(
      'created',
    );
    await expect(
      controller.update(user, 'c1', updateDto as never),
    ).resolves.toBe('updated');

    expect(service.list).toHaveBeenCalledWith(user);
    expect(service.create).toHaveBeenCalledWith(user, createDto);
    expect(service.update).toHaveBeenCalledWith(user, 'c1', updateDto);
  });

  it('propagates a service refusal unchanged', async () => {
    const service = {
      list: jest.fn(),
      create: jest.fn().mockRejectedValue(new Error('duplicate name')),
      update: jest.fn(),
    };
    const controller = new PayrollComponentsController(
      service as unknown as PayrollComponentsService,
    );
    await expect(
      controller.create(user, { name: 'Basic' } as never),
    ).rejects.toThrow('duplicate name');
  });
});
