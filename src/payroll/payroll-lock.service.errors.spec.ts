import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { PayrollLockService } from './payroll-lock.service';

/**
 * PayrollLockService error/validation paths: isLocked and get turn a failed
 * lock read into a 500, and both lock and get refuse a malformed month
 * before the clock or any DB read runs.
 */
const user: RequestUser = {
  userId: 'owner-1',
  tenantId: 'tenant-1',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

function setup(result: { data: unknown; error: unknown }) {
  const maybeSingle = jest.fn(() => Promise.resolve(result));
  const eq = jest.fn(() => ({ eq, maybeSingle }));
  const qb = { select: jest.fn(() => ({ eq })) };
  const from = jest.fn((table: string) => {
    if (table !== 'payroll_month_locks') {
      throw new Error(`unexpected table ${table}`);
    }
    return qb;
  });
  const factory = { createAdmin: jest.fn(() => ({ from })) };
  const clock = { today: jest.fn() };
  const pg = { withTransaction: jest.fn() };
  const service = new PayrollLockService(
    factory as never,
    pg as never,
    clock as never,
  );
  return { service, from, clock, pg };
}

describe('PayrollLockService — read failures and month validation', () => {
  it('isLocked turns a failed lock read into a 500', async () => {
    const { service } = setup({ data: null, error: { message: 'down' } });
    await expect(service.isLocked('tenant-1', '2026-10')).rejects.toMatchObject(
      {
        status: 500,
        response: { message: 'Failed to read the payroll lock state' },
      },
    );
  });

  it('lock refuses a malformed month before reading the clock or DB', async () => {
    const { service, clock, pg } = setup({ data: null, error: null });
    await expect(service.lock(user, '2026-13')).rejects.toMatchObject({
      status: 422,
      response: { message: 'month must be a real month written as YYYY-MM' },
    });
    expect(clock.today).not.toHaveBeenCalled();
    expect(pg.withTransaction).not.toHaveBeenCalled();
  });

  it('get refuses a malformed month before any DB read', async () => {
    const { service, from } = setup({ data: null, error: null });
    await expect(service.get(user, '2026-1')).rejects.toMatchObject({
      status: 422,
    });
    expect(from).not.toHaveBeenCalled();
  });

  it('get turns a failed lock read into a 500', async () => {
    const { service } = setup({ data: null, error: { message: 'down' } });
    await expect(service.get(user, '2026-10')).rejects.toMatchObject({
      status: 500,
      response: { message: 'Failed to load the payroll lock' },
    });
  });
});
