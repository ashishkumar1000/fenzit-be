import type { RequestUser } from '../common/interfaces/request-user.interface';
import { AdminController } from './admin.controller';
import type { AdminService } from './admin.service';

const user: RequestUser = {
  userId: 'admin-1',
  tenantId: null,
  role: null,
  platformAdmin: true,
  rawJwt: 'jwt',
};

describe('AdminController routes', () => {
  let service: { lookup: jest.Mock; setPlatformAdmin: jest.Mock };
  let controller: AdminController;

  beforeEach(() => {
    service = {
      lookup: jest.fn().mockResolvedValue({}),
      setPlatformAdmin: jest.fn().mockResolvedValue({}),
    };
    controller = new AdminController(service as unknown as AdminService);
  });

  it('forwards the trimmed phone query to the dossier lookup', async () => {
    const result = { user: { id: 'u1' } };
    service.lookup.mockResolvedValue(result);

    await expect(controller.lookup({ phone: '9876543210' })).resolves.toBe(
      result,
    );
    expect(service.lookup).toHaveBeenCalledWith('9876543210');
  });

  it('forwards the caller, target id and flag value to the flag write', async () => {
    const result = { userId: 'u2', platformAdmin: true };
    service.setPlatformAdmin.mockResolvedValue(result);

    await expect(
      controller.setPlatformAdmin(user, 'u2', { value: true }),
    ).resolves.toBe(result);
    expect(service.setPlatformAdmin).toHaveBeenCalledWith(user, 'u2', true);
  });
});
