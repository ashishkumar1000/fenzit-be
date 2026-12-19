import type { PoolClient } from 'pg';
import { HttpException, HttpStatus } from '@nestjs/common';
import { Role } from '../common/enums/role.enum';
import { ErrorCode } from '../common/enums/error-code.enum';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import type { DayGridRow } from '../common/day-status/grid-reader';
import type { DayContext } from '../common/day-status/day-context';
import { StorageService } from '../storage/storage.service';
import { DashboardService } from './dashboard';
import { DashboardFlagReads } from './dashboard-flags';

/**
 * 19-2 unresolved-past-flag strips: checkout-missing and fake-location
 * reads map into the wire shapes, numeric attemptCount conversion,
 * avatar signing (a failed sign degrades to null), and a missing tenant
 * timezone fails loud with the pinned 500 body.
 */

const mockGrid = jest.fn();
jest.mock('../common/day-status/grid-reader', () => ({
  ...jest.requireActual('../common/day-status/grid-reader'),
  readDayStatusGrid: (...args: unknown[]) => mockGrid(...args),
}));

const TENANT = '11111111-1111-4111-8111-111111111111';
const OWNER = '55555555-5555-4555-8555-555555555555';
const TODAY = '2026-11-24';
const OFFICE = 'b0000000-0000-4000-8000-0000000000a1';
const EMP = '22222222-2222-4222-8222-222222222201';
const owner: RequestUser = {
  userId: OWNER,
  tenantId: TENANT,
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

function gridRow(): DayGridRow {
  const ctx: DayContext = {
    tenantId: TENANT,
    employeeId: EMP,
    workDate: TODAY,
    timezone: 'Asia/Kolkata',
    trackedBase: true,
    tracked: true,
    enableDayGraceBlocks: false,
    officeId: OFFICE,
    officeName: 'Andheri',
    officeLat: 19.1,
    officeLng: 72.8,
    radiusM: 100,
    officeRulesId: 'rule-1',
    startMinute: 570,
    endMinute: 1110,
    midpointMinute: 840,
    lateCutoffMinutes: 0,
    fullDayMinutes: 480,
    halfDayMinutes: 240,
    isWeeklyOff: false,
    holidayId: null,
    holidayName: null,
    isWorkingDay: true,
    leaveState: null,
    leavePart: null,
    leaveRequestId: null,
  };
  return {
    employeeId: EMP,
    workDate: TODAY,
    today: TODAY,
    ctx,
    record: null,
    override: null,
    hasUnackMockedAttempt: false,
    latestCorrection: null,
  };
}

function txOver(opts: {
  timezone?: string | null;
  checkoutMissing?: Array<Record<string, unknown>>;
  fakeLocation?: Array<Record<string, unknown>>;
}) {
  const query = jest.fn((sql: string) => {
    if (sql.includes('attendance_today'))
      return Promise.resolve({ rows: [{ today: TODAY }] });
    if (sql.includes('select distinct a.employee_id'))
      return Promise.resolve({ rows: [{ employee_id: EMP }] });
    if (
      sql.includes('select id, name, country_code, phone_number, avatar_key')
    ) {
      return Promise.resolve({
        rows: [
          {
            id: EMP,
            name: 'Zara',
            country_code: '+91',
            phone_number: '9000000001',
            avatar_key: null,
          },
        ],
      });
    }
    if (sql.includes('from public.leave_request_days d'))
      return Promise.resolve({ rows: [], rowCount: 0 });
    if (sql.includes('from public.attendance_offices'))
      return Promise.resolve({ rows: [], rowCount: 0 });
    if (sql.includes('from public.tenants')) {
      const timezone =
        opts.timezone === undefined ? 'Asia/Kolkata' : opts.timezone;
      return Promise.resolve({
        rows: timezone ? [{ timezone }] : [],
        rowCount: timezone ? 1 : 0,
      });
    }
    if (sql.includes('from public.attendance_records r'))
      return Promise.resolve({ rows: opts.checkoutMissing ?? [] });
    if (sql.includes('from public.attendance_attempts'))
      return Promise.resolve({ rows: opts.fakeLocation ?? [] });
    throw new Error(`unexpected SQL: ${sql}`);
  });
  return { tx: { query } as unknown as PoolClient };
}

function serviceOver(tx: PoolClient): DashboardService {
  const pg = {
    withTransaction: async <T>(work: (client: PoolClient) => Promise<T>) =>
      work(tx),
  } as unknown as PgPoolFactory;
  const storage = {
    presignReadUrl: jest.fn(async (key: string) => {
      if (key === 'bad') throw new Error('sign failed');
      return `signed:${key}`;
    }),
  } as unknown as StorageService;
  return new DashboardService(pg, new DashboardFlagReads(), storage);
}

beforeEach(() => {
  mockGrid.mockReset().mockResolvedValue([gridRow()]);
});

describe('DashboardService.today flag strips', () => {
  it('maps flag rows, numbers attemptCount and signs avatars (bad key -> null)', async () => {
    const { tx } = txOver({
      checkoutMissing: [
        {
          employee_id: EMP,
          work_date: '2026-11-20',
          employee_name: 'Zara',
          avatar_key: 'ck1',
          office_name: 'Andheri',
          attempt_count: '',
        },
      ],
      fakeLocation: [
        {
          employee_id: EMP,
          work_date: '2026-11-23',
          employee_name: 'Zara',
          avatar_key: 'bad',
          office_name: 'Andheri',
          attempt_count: '4',
        },
      ],
    });
    const result = await serviceOver(tx).today(owner, undefined);
    expect(result.flags.checkoutMissing).toEqual([
      {
        employeeId: EMP,
        employeeName: 'Zara',
        avatarUrl: 'signed:ck1',
        workDate: '2026-11-20',
        officeName: 'Andheri',
      },
    ]);
    expect(result.flags.fakeLocationAttempt).toEqual([
      {
        employeeId: EMP,
        employeeName: 'Zara',
        avatarUrl: null,
        workDate: '2026-11-23',
        officeName: 'Andheri',
        attemptCount: 4,
      },
    ]);
  });

  it('500s when the tenant timezone cannot be resolved', async () => {
    const { tx } = txOver({ timezone: null });
    const err = await serviceOver(tx)
      .today(owner, undefined)
      .catch((e: unknown) => e as HttpException);
    expect(err).toBeInstanceOf(HttpException);
    expect(err.getStatus()).toBe(HttpStatus.INTERNAL_SERVER_ERROR);
    expect((err.getResponse() as { error_code: string }).error_code).toBe(
      ErrorCode.INTERNAL_SERVER_ERROR,
    );
  });
});
