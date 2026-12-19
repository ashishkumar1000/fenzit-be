import type { RequestUser } from '../common/interfaces/request-user.interface';
import { AdminReportsController } from './admin-reports.controller';
import type { AdminReportsService } from './admin-reports.service';

const user: RequestUser = {
  userId: 'admin-1',
  tenantId: null,
  role: null,
  platformAdmin: true,
  rawJwt: 'jwt',
};

describe('AdminReportsController routes', () => {
  let service: { list: jest.Mock; resolve: jest.Mock };
  let controller: AdminReportsController;

  beforeEach(() => {
    service = {
      list: jest.fn().mockResolvedValue([]),
      resolve: jest.fn().mockResolvedValue({}),
    };
    controller = new AdminReportsController(
      service as unknown as AdminReportsService,
    );
  });

  it('forwards the optional status filter to the queue read', async () => {
    const rows = [{ id: 'report-1' }];
    service.list.mockResolvedValue(rows);

    await expect(controller.list({ status: 'hidden' })).resolves.toBe(rows);
    await controller.list({});
    expect(service.list).toHaveBeenNthCalledWith(1, 'hidden');
    expect(service.list).toHaveBeenNthCalledWith(2, undefined);
  });

  it('forwards the reviewer, report id and action to resolve', async () => {
    const result = { id: 'report-1', status: 'hidden' };
    service.resolve.mockResolvedValue(result);

    await expect(
      controller.resolve(user, 'report-1', { action: 'hide' }),
    ).resolves.toBe(result);
    expect(service.resolve).toHaveBeenCalledWith(user, 'report-1', 'hide');
  });
});
