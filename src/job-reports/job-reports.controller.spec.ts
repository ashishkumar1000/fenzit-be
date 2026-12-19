import { CAN_KEY } from '../common/decorators/can.decorator';
import { JobReportsService } from './job-reports.service';
import { ApprovalQueueService } from './approval-queue.service';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { Permission } from '../common/permissions/permissions';
import {
  ApprovalQueueController,
  JobReportsController,
} from './job-reports.controller';

/**
 * 24-4 — `job.approve` became tree-derived (employees and viewers hold it so a
 * manager can reach the decision service), so the two tenant-wide owner
 * surfaces must NOT be gated on it: an employee would otherwise read every
 * colleague's pending jobs and the whole owner report.
 */
function permissionOf(proto: object, handler: string): unknown {
  const fn = (proto as Record<string, unknown>)[handler] as object;
  return Reflect.getMetadata(CAN_KEY, fn);
}

describe('job report and approval-queue route permissions (24-4)', () => {
  it.each<[string, Permission]>([
    ['ownerReport', 'job.reports'],
    ['employeeReport', 'job.read_own'],
  ])('JobReportsController.%s is gated by %s', (handler, permission) => {
    expect(permissionOf(JobReportsController.prototype, handler)).toEqual([
      permission,
    ]);
  });

  it.each<[string, Permission]>([
    ['list', 'job.reports'],
    ['listMine', 'job.read_own'],
  ])('ApprovalQueueController.%s is gated by %s', (handler, permission) => {
    expect(permissionOf(ApprovalQueueController.prototype, handler)).toEqual([
      permission,
    ]);
  });
});

describe('job report and approval-queue controller delegation', () => {
  const user: RequestUser = {
    userId: 'owner-uuid',
    tenantId: 'tenant-uuid',
    role: Role.COMPANY_ADMIN,
    platformAdmin: false,
    rawJwt: 'jwt',
  };

  it('JobReportsController.ownerReport delegates the caller and query', async () => {
    const ownerReport = jest.fn().mockResolvedValue({ headline: {} });
    const controller = new JobReportsController({
      ownerReport,
    } as unknown as JobReportsService);
    const query = { from: '2026-11-01', to: '2026-11-02' };

    await expect(controller.ownerReport(user, query as never)).resolves.toEqual(
      { headline: {} },
    );
    expect(ownerReport).toHaveBeenCalledWith(user, query);
  });

  it('JobReportsController.employeeReport delegates the caller and query', async () => {
    const employeeReport = jest.fn().mockResolvedValue({ created: {} });
    const controller = new JobReportsController({
      employeeReport,
    } as unknown as JobReportsService);
    const query = { from: '2026-11-01', to: '2026-11-02' };

    await expect(
      controller.employeeReport(user, query as never),
    ).resolves.toEqual({ created: {} });
    expect(employeeReport).toHaveBeenCalledWith(user, query);
  });

  it('ApprovalQueueController.listMine delegates the caller and query', async () => {
    const listOwn = jest.fn().mockResolvedValue({ data: [] });
    const controller = new ApprovalQueueController({
      listOwn,
    } as unknown as ApprovalQueueService);
    const query = { limit: 20 };

    await expect(controller.listMine(user, query as never)).resolves.toEqual({
      data: [],
    });
    expect(listOwn).toHaveBeenCalledWith(user, query);
  });

  it('ApprovalQueueController.list delegates the caller and query', async () => {
    const list = jest.fn().mockResolvedValue({ data: [] });
    const controller = new ApprovalQueueController({
      list,
    } as unknown as ApprovalQueueService);
    const query = { olderThanHours: 24 };

    await expect(controller.list(user, query as never)).resolves.toEqual({
      data: [],
    });
    expect(list).toHaveBeenCalledWith(user, query);
  });
});
