import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { PayrollMonthStatusService } from './payroll-month-status.service';

/**
 * PayrollMonthStatusService.userName(): the approver name is display-only —
 * a failed users lookup is logged and the month status still answers with
 * approvedByName null instead of failing the whole read.
 */
const user: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-1',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

function chain(result: { data: unknown; error: unknown }) {
  const builder: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'in', 'order']) {
    builder[m] = jest.fn(() => builder);
  }
  builder['then'] = (
    resolve: (v: unknown) => unknown,
    reject: (e: unknown) => unknown,
  ) => Promise.resolve(result).then(resolve, reject);
  return builder;
}

describe('PayrollMonthStatusService — approver name lookup failure', () => {
  it('answers with approvedByName null when the approver read fails', async () => {
    const admin = {
      from: jest.fn((table: string) => {
        if (table === 'payroll_month_locks') {
          return chain({ data: [], error: null });
        }
        if (table === 'payroll_runs') {
          return chain({
            data: [
              {
                month: '2026-11',
                status: 'completed',
                summary: { divisor: 'fixed-26' },
                approved_at: '2026-12-02T00:00:00Z',
                approved_by: 'owner-1',
              },
            ],
            error: null,
          });
        }
        if (table === 'users') {
          const qb: Record<string, unknown> = {};
          qb['select'] = jest.fn(() => qb);
          qb['eq'] = jest.fn(() => qb);
          qb['maybeSingle'] = jest.fn(() =>
            Promise.resolve({ data: null, error: { message: 'users down' } }),
          );
          return qb;
        }
        throw new Error(`unexpected table ${table}`);
      }),
    };
    const tx = {
      query: jest.fn((sql: string) => {
        if (sql.includes('m.is_owner') && !sql.includes('not m.is_owner')) {
          return Promise.resolve({
            rows: [{ user_id: 'owner-1', name: 'Owner', disabled: false }],
          });
        }
        if (sql.includes('created_at >')) {
          return Promise.resolve({ rows: [{ n: 0 }] });
        }
        if (sql.includes('payroll_off_cycle_lines')) {
          return Promise.resolve({ rows: [{ n: 0 }] });
        }
        if (sql.includes('leave_request_days')) {
          return Promise.resolve({ rows: [{ n: 0 }] });
        }
        if (sql.includes('attendance_records')) {
          return Promise.resolve({ rows: [{ n: 0 }] });
        }
        return Promise.reject(new Error(`unexpected SQL: ${sql}`));
      }),
    };
    const factory = { createAdmin: jest.fn(() => admin) };
    const pg = {
      withTransaction: jest.fn((work: (client: unknown) => Promise<unknown>) =>
        work(tx),
      ),
    };
    const clock = { today: jest.fn().mockResolvedValue('2026-12-03') };
    const settings = {
      read: jest.fn().mockResolvedValue({
        divisorConvention: 'fixed-26',
        firstSalaryMonth: '2026-09',
        updatedAt: null,
      }),
    };
    const service = new PayrollMonthStatusService(
      factory as never,
      pg as never,
      clock as never,
      settings as never,
    );
    const status = await service.monthStatus(user, '2026-11');
    expect(status.approval).toMatchObject({
      state: 'approved',
      approvedAt: '2026-12-02T00:00:00Z',
      approvedByName: null,
    });
  });
});
