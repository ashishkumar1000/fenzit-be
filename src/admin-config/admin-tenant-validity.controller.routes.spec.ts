import type { RequestUser } from '../common/interfaces/request-user.interface';
import { AdminTenantValidityController } from './admin-tenant-validity.controller';
import type { AdminTenantValidityService } from './admin-tenant-validity.service';

const user: RequestUser = {
  userId: 'admin-1',
  tenantId: null,
  role: null,
  platformAdmin: true,
  rawJwt: 'jwt',
};

describe('AdminTenantValidityController routes', () => {
  it('forwards the actor, company id and validUntil instant', async () => {
    const service = { setValidity: jest.fn().mockResolvedValue({}) };
    const controller = new AdminTenantValidityController(
      service as unknown as AdminTenantValidityService,
    );
    const result = {
      tenantId: 'tenant-1',
      validUntil: '2027-08-01T00:00:00.000Z',
    };
    service.setValidity.mockResolvedValue(result);

    await expect(
      controller.setValidity(user, 'tenant-1', {
        validUntil: '2027-08-01T00:00:00.000Z',
      }),
    ).resolves.toBe(result);
    expect(service.setValidity).toHaveBeenCalledWith(
      user.userId,
      'tenant-1',
      '2027-08-01T00:00:00.000Z',
    );
  });
});
