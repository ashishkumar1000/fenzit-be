import { Logger } from '@nestjs/common';
import {
  alertApproversOfSubmission,
  alertCreatorOfDecision,
  changedEditFields,
  type JobBeforeUpdate,
} from './pending-job-notifications';

const JOB = {
  id: 'job-uuid',
  tenant_id: 'tenant-uuid',
  job_number: 'JB-0001',
  customer_id: 'cust-1',
  created_by: 'emp-1',
};

function adminWith(options: {
  customer?: { data: unknown; error: unknown };
  user?: { data: unknown; error: unknown };
  insert?: { error: unknown };
}) {
  const insert = jest.fn().mockResolvedValue(options.insert ?? { error: null });
  const from = jest.fn((table: string) => {
    if (table === 'customers') {
      const maybeSingle = jest
        .fn()
        .mockResolvedValue(
          options.customer ?? { data: { name: 'Priya' }, error: null },
        );
      const eq2 = jest.fn().mockReturnValue({ maybeSingle });
      const eq1 = jest.fn().mockReturnValue({ eq: eq2 });
      return { select: jest.fn().mockReturnValue({ eq: eq1 }) };
    }
    if (table === 'users') {
      const maybeSingle = jest
        .fn()
        .mockResolvedValue(
          options.user ?? { data: { name: 'Asha' }, error: null },
        );
      const eq1 = jest.fn().mockReturnValue({ maybeSingle });
      return { select: jest.fn().mockReturnValue({ eq: eq1 }) };
    }
    if (table === 'notifications') {
      return { insert };
    }
    throw new Error(`unexpected table ${table}`);
  });
  return { from, insert } as never;
}

describe('pending-job-notifications — failure isolation and edit diff', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('drops an approver alert when the employee name read fails', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const admin = adminWith({
      user: { data: null, error: { message: 'users down' } },
    });

    await expect(
      alertApproversOfSubmission(admin, JOB as never, ['owner-uuid'], 'emp-1'),
    ).resolves.toBeUndefined();
    expect(error).toHaveBeenCalled();
  });

  it('drops a decision alert when the notification insert fails', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const admin = adminWith({
      insert: { error: { message: 'notifications down' } },
    });

    await expect(
      alertCreatorOfDecision(
        admin,
        JOB as never,
        'owner-uuid',
        'approve',
        null,
      ),
    ).resolves.toBeUndefined();
    expect(error).toHaveBeenCalled();
  });

  it('records technicianId when the owner moves a pending job to another employee', () => {
    const before = {
      created_by: 'emp-1',
      status: 'pending_approval',
      technician_id: 'tech-old',
      description: null,
      scheduled_start: '2026-09-01T10:00:00Z',
      scheduled_end: null,
      notes_for_technician: null,
      priority: 'normal',
      service_location: 'Loc',
      skill_id: null,
      customer_id: 'cust-1',
    } as unknown as JobBeforeUpdate;

    expect(
      changedEditFields(before, { technicianId: 'tech-new' } as never),
    ).toEqual(['technicianId']);
    expect(
      changedEditFields(before, { technicianId: 'tech-old' } as never),
    ).toEqual([]);
  });
});
