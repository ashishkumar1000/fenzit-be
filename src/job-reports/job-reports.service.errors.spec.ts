import { InternalServerErrorException } from '@nestjs/common';
import { JobReportsService } from './job-reports.service';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';

const TENANT = 'tenant-A';
const EMP = 'emp-1';

const user = (userId: string, role: Role): RequestUser => ({
  userId,
  tenantId: TENANT,
  role,
  platformAdmin: false,
  rawJwt: 'jwt',
});

type JobRow = {
  id: string;
  job_number: string;
  created_by: string | null;
  status: string;
  created_at: string;
  decided_at: string | null;
  rejection_reason: string | null;
};

function fakeFactory(options: {
  windowJobs?: JobRow[];
  assigned?: { count: number | null; error: unknown };
  completed?: { count: number | null; error: unknown };
}) {
  const from = jest.fn((table: string) => {
    if (table !== 'jobs') throw new Error(`unexpected table ${table}`);
    return {
      select: jest.fn((columns: string, selectOptions?: unknown) => {
        if (
          columns === 'id' &&
          (selectOptions as { head?: boolean } | undefined)?.head
        ) {
          const state: { assigned: boolean } = { assigned: false };
          const node: Record<string, unknown> = {};
          for (const m of ['eq', 'gte']) {
            node[m] = jest.fn(() => node);
          }
          node['in'] = jest.fn(() => {
            state.assigned = true;
            return Promise.resolve(
              options.assigned ?? { count: 0, error: null },
            );
          });
          node['lt'] = jest.fn(() =>
            state.assigned
              ? node
              : Promise.resolve(options.completed ?? { count: 0, error: null }),
          );
          return node;
        }
        const node: Record<string, unknown> = {};
        for (const m of ['eq', 'gte', 'lt', 'order']) {
          node[m] = jest.fn(() => node);
        }
        node['range'] = jest.fn(() =>
          Promise.resolve({
            data: options.windowJobs ?? [],
            error: null,
          }),
        );
        return node;
      }),
    };
  });
  return {
    factory: { createAdmin: jest.fn(() => ({ from })) },
    from,
  };
}

describe('JobReportsService.employeeReport — outcome maths and failures', () => {
  it('counts rejection reasons, orders newest decision first and caps the list while keeping the true total', async () => {
    const rejected = Array.from({ length: 51 }, (_, i) => ({
      id: `r-${i}`,
      job_number: `JB-${i}`,
      created_by: EMP,
      status: 'rejected',
      created_at: '2026-11-01T00:00:00Z',
      decided_at: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString(),
      rejection_reason: i === 50 ? 'Latest reason' : null,
    }));
    const cancelled = {
      id: 'c-1',
      job_number: 'JB-C',
      created_by: EMP,
      status: 'cancelled',
      created_at: '2026-11-01T00:00:00Z',
      // Cancelled rows carry a decision stamp that must not skew wait stats.
      decided_at: '2026-11-01T05:00:00Z',
      rejection_reason: null,
    };
    const approved = {
      id: 'a-1',
      job_number: 'JB-A',
      created_by: EMP,
      status: 'approved',
      created_at: '2026-11-01T00:00:00Z',
      decided_at: '2026-11-01T00:30:00Z',
      rejection_reason: null,
    };
    const { factory } = fakeFactory({
      windowJobs: [...rejected, cancelled, approved],
      assigned: { count: 2, error: null },
      completed: { count: 1, error: null },
    });

    const report = await new JobReportsService(factory as never).employeeReport(
      user(EMP, Role.EMPLOYEE),
      { from: '2026-11-01', to: '2026-11-02' },
    );

    expect(report.rejectionReasonsTotal).toBe(51);
    expect(report.rejectionReasons).toHaveLength(50);
    expect(report.rejectionReasons[0]).toEqual({
      jobId: 'r-50',
      jobNumber: 'JB-50',
      reason: 'Latest reason',
      decidedAt: '2026-11-01T00:50:00.000Z',
    });
    expect(report.assignedNow).toBe(2);
    expect(report.completedInRange).toBe(1);
  });

  it('excludes cancelled jobs from decision-wait figures while keeping them out of approval rate', async () => {
    const base = {
      created_by: EMP,
      created_at: '2026-11-01T00:00:00Z',
      rejection_reason: null,
    };
    const { factory } = fakeFactory({
      windowJobs: [
        {
          ...base,
          id: 'a-1',
          job_number: 'JB-A',
          status: 'approved',
          decided_at: '2026-11-01T00:30:00Z',
        },
        {
          ...base,
          id: 'r-1',
          job_number: 'JB-R',
          status: 'rejected',
          decided_at: '2026-11-01T01:00:00Z',
        },
        {
          ...base,
          id: 'c-1',
          job_number: 'JB-C',
          status: 'cancelled',
          decided_at: '2026-11-01T05:00:00Z',
        },
      ],
    });

    const report = await new JobReportsService(factory as never).employeeReport(
      user(EMP, Role.EMPLOYEE),
      { from: '2026-11-01', to: '2026-11-02' },
    );

    expect(report.averageMinutesToDecision).toBe(45);
    expect(report.medianMinutesToDecision).toBe(45);
    expect(report.approvalRate).toBe(0.5);
    expect(report.rejectionReasonsTotal).toBe(1);
  });

  it('maps an assigned-count query failure to 500', async () => {
    const { factory } = fakeFactory({
      assigned: { count: null, error: { message: 'assigned failed' } },
    });
    await expect(
      new JobReportsService(factory as never).employeeReport(
        user(EMP, Role.EMPLOYEE),
        {},
      ),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('maps a completed-count query failure to 500', async () => {
    const { factory } = fakeFactory({
      completed: { count: null, error: { message: 'completed failed' } },
    });
    await expect(
      new JobReportsService(factory as never).employeeReport(
        user(EMP, Role.EMPLOYEE),
        {},
      ),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
  });
});
