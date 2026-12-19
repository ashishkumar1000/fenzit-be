import 'reflect-metadata';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { SalaryStructuresController } from './salary-structures.controller';
import type { SalaryStructuresService } from './salary-structures.service';

/**
 * SalaryStructuresController delegation: list, preview and save carry the
 * current user, the employee's userId and the DTO to the structures service.
 */
const user: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-1',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

describe('SalaryStructuresController', () => {
  it('delegates list, preview and save with user, userId and dto', async () => {
    const service = {
      list: jest.fn().mockResolvedValue(['revision']),
      preview: jest.fn().mockResolvedValue({ monthlyGross: '0.00', lines: [] }),
      save: jest.fn().mockResolvedValue('saved'),
    };
    const controller = new SalaryStructuresController(
      service as unknown as SalaryStructuresService,
    );
    const previewDto = { lines: [] };
    const saveDto = { effectiveFrom: '2026-09-01', lines: [] };

    await expect(controller.list(user, 'u1')).resolves.toEqual(['revision']);
    await expect(
      controller.preview(user, 'u1', previewDto as never),
    ).resolves.toEqual({ monthlyGross: '0.00', lines: [] });
    await expect(controller.save(user, 'u1', saveDto as never)).resolves.toBe(
      'saved',
    );

    expect(service.list).toHaveBeenCalledWith(user, 'u1');
    expect(service.preview).toHaveBeenCalledWith(user, 'u1', previewDto);
    expect(service.save).toHaveBeenCalledWith(user, 'u1', saveDto);
  });

  it('propagates the service 404 for a non-member', async () => {
    const service = {
      list: jest.fn().mockRejectedValue(new Error('not a member')),
      preview: jest.fn(),
      save: jest.fn(),
    };
    const controller = new SalaryStructuresController(
      service as unknown as SalaryStructuresService,
    );
    await expect(controller.list(user, 'ghost')).rejects.toThrow(
      'not a member',
    );
  });
});
