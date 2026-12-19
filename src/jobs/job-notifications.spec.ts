import { Logger } from '@nestjs/common';
import { insertJobAssignedNotification } from './job-notifications';

const JOB = {
  id: 'job-uuid',
  tenant_id: 'tenant-uuid',
  job_number: 'JB-0001',
  customer_id: 'cust-1',
  scheduled_start: '2026-09-01T10:00:00Z',
};

function adminWith(options: {
  customer?: { data: unknown; error: unknown };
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
    if (table === 'notifications') {
      return { insert };
    }
    throw new Error(`unexpected table ${table}`);
  });
  return { from, insert };
}

describe('insertJobAssignedNotification', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('inserts one job.assigned row with the customer name from the read', async () => {
    const admin = adminWith({});
    await insertJobAssignedNotification(admin as never, JOB, 'tech-1');
    expect(admin.insert).toHaveBeenCalledWith({
      tenant_id: 'tenant-uuid',
      user_id: 'tech-1',
      job_id: 'job-uuid',
      event_type: 'job.assigned',
      payload: {
        job_number: 'JB-0001',
        scheduled_start: '2026-09-01T10:00:00Z',
        customer_name: 'Priya',
      },
    });
  });

  it('skips the customer read when the caller already knows the name', async () => {
    const admin = adminWith({});
    await insertJobAssignedNotification(admin as never, JOB, 'tech-1', 'Asha');
    expect(admin.from).not.toHaveBeenCalledWith('customers');
    expect(admin.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ customer_name: 'Asha' }),
      }),
    );
  });

  it('drops the notification (logs) when the customer read fails', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const admin = adminWith({
      customer: { data: null, error: { message: 'customers down' } },
    });

    await expect(
      insertJobAssignedNotification(admin as never, JOB, 'tech-1'),
    ).resolves.toBeUndefined();
    expect(error).toHaveBeenCalled();
    expect(admin.insert).not.toHaveBeenCalled();
  });

  it('drops the notification (logs) when the notification insert fails', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const admin = adminWith({
      insert: { error: { message: 'notifications down' } },
    });

    await expect(
      insertJobAssignedNotification(admin as never, JOB, 'tech-1', 'Asha'),
    ).resolves.toBeUndefined();
    expect(error).toHaveBeenCalled();
  });
});
