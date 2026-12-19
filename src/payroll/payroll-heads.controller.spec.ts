import 'reflect-metadata';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { PayrollHeadsController } from './payroll-heads.controller';
import type { DeductionHeadsService } from './deduction-heads.service';

/**
 * PayrollHeadsController delegation: every route hands the current user and
 * its argument to DeductionHeadsService, and DELETE confirms only on the
 * exact string 'true' (anything else is passed as false so the service
 * refuses it).
 */
const user: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-1',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

function setup() {
  const service = {
    list: jest.fn().mockResolvedValue(['head']),
    save: jest.fn().mockResolvedValue('saved'),
    update: jest.fn().mockResolvedValue('updated'),
    resume: jest.fn().mockResolvedValue('resumed'),
    remove: jest.fn().mockResolvedValue('removed'),
    deactivate: jest.fn().mockResolvedValue('retired'),
  };
  const controller = new PayrollHeadsController(
    service as unknown as DeductionHeadsService,
  );
  return { controller, service };
}

describe('PayrollHeadsController', () => {
  it('delegates list, save, update and resume', async () => {
    const { controller, service } = setup();
    const dto = { name: 'PT' };
    await expect(controller.list(user)).resolves.toEqual(['head']);
    await expect(controller.save(user, dto as never)).resolves.toBe('saved');
    await expect(controller.update(user, 'h1', dto as never)).resolves.toBe(
      'updated',
    );
    await expect(controller.resume(user, 'h1')).resolves.toBe('resumed');
    expect(service.list).toHaveBeenCalledWith(user);
    expect(service.save).toHaveBeenCalledWith(user, dto);
    expect(service.update).toHaveBeenCalledWith(user, 'h1', dto);
    expect(service.resume).toHaveBeenCalledWith(user, 'h1');
  });

  it.each([
    ['true', true],
    ['false', false],
    [undefined, false],
    ['TRUE', false],
  ])('passes ?confirm=%p as %p to remove', async (confirm, expected) => {
    const { controller, service } = setup();
    await expect(controller.remove(user, 'h1', confirm)).resolves.toBe(
      'removed',
    );
    expect(service.remove).toHaveBeenCalledWith(user, 'h1', expected);
  });

  it('passes the deactivate confirm flag through to the service', async () => {
    const { controller, service } = setup();
    await expect(
      controller.deactivate(user, 'h1', { confirm: true }),
    ).resolves.toBe('retired');
    expect(service.deactivate).toHaveBeenCalledWith(user, 'h1', true);
  });
});
