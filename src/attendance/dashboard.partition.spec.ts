import type { PoolClient } from 'pg';
import { Role } from '../common/enums/role.enum';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import type { DayGridRow } from '../common/day-status/grid-reader';
import type { DayContext } from '../common/day-status/day-context';
import { StorageService } from '../storage/storage.service';
import { DashboardService } from './dashboard';
import { DashboardFlagReads } from './dashboard-flags';

/**
 * 19-2/20-2 dashboard partition invariants: checkedIn + notCheckedIn +
 * onLeave + shortDay === tracked and late <= checkedIn across
 * weekly_off/holiday/rule-7/rule-6/override fixtures, with the real engine
 * and flag reads (only the grid reader is mocked).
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

function ctx(over: Partial<DayContext> = {}): DayContext {
  return {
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
    ...over,
  };
}

function record(
  checkinAt: string,
  checkoutAt: string | null = null,
): DayGridRow['record'] {
  return {
    employee_id: EMP,
    work_date: TODAY,
    checkin_at: checkinAt,
    checkout_at: checkoutAt,
    checkin_distance_m: null,
    checkout_distance_m: null,
  };
}

function gridRow(
  over: {
    employeeId?: string;
    ctx?: Partial<DayContext>;
    record?: DayGridRow['record'];
    override?: DayGridRow['override'];
  } = {},
): DayGridRow {
  const employeeId = over.employeeId ?? EMP;
  return {
    employeeId,
    workDate: TODAY,
    today: TODAY,
    ctx: ctx({ employeeId, ...(over.ctx ?? {}) }),
    record: over.record ?? null,
    override: over.override ?? null,
    hasUnackMockedAttempt: false,
    latestCorrection: null,
  };
}

function serviceOver(rows: DayGridRow[]): DashboardService {
  mockGrid.mockResolvedValue(rows);
  const query = jest.fn((sql: string) => {
    if (sql.includes('attendance_today'))
      return Promise.resolve({ rows: [{ today: TODAY }] });
    if (sql.includes('select distinct a.employee_id')) {
      const ids = [...new Set(rows.map((r) => r.employeeId))];
      return Promise.resolve({
        rows: ids.map((employee_id) => ({ employee_id })),
      });
    }
    if (
      sql.includes('select id, name, country_code, phone_number, avatar_key')
    ) {
      return Promise.resolve({
        rows: rows.map((r) => ({
          id: r.employeeId,
          name: `Name ${r.employeeId.slice(-1)}`,
          country_code: '+91',
          phone_number: '9000000001',
          avatar_key: null,
        })),
      });
    }
    if (sql.includes('from public.leave_request_days d'))
      return Promise.resolve({ rows: [] });
    if (sql.includes('from public.attendance_offices'))
      return Promise.resolve({ rows: [] });
    if (sql.includes('from public.tenants'))
      return Promise.resolve({ rows: [{ timezone: 'Asia/Kolkata' }] });
    if (sql.includes('from public.attendance_records r'))
      return Promise.resolve({ rows: [] });
    if (sql.includes('from public.attendance_attempts'))
      return Promise.resolve({ rows: [] });
    throw new Error(`unexpected SQL: ${sql}`);
  });
  const pg = {
    withTransaction: async <T>(work: (client: PoolClient) => Promise<T>) =>
      work({ query } as unknown as PoolClient),
  } as unknown as PgPoolFactory;
  const storage = {
    presignReadUrl: jest.fn(async (key: string) => `signed:${key}`),
  } as unknown as StorageService;
  return new DashboardService(pg, new DashboardFlagReads(), storage);
}

const FIXTURES: Array<{
  name: string;
  row: DayGridRow;
  counts: Partial<{
    checkedIn: number;
    notCheckedIn: number;
    onLeave: number;
    shortDay: number;
    late: number;
  }>;
  status: string;
}> = [
  {
    name: 'weekly_off',
    row: gridRow({ ctx: { isWeeklyOff: true, isWorkingDay: false } }),
    counts: { checkedIn: 0, notCheckedIn: 1, onLeave: 0, shortDay: 0, late: 0 },
    status: 'not_checked_in',
  },
  {
    name: 'holiday',
    row: gridRow({
      ctx: { holidayId: 'h1', holidayName: 'Diwali', isWorkingDay: false },
    }),
    counts: { checkedIn: 0, notCheckedIn: 1, onLeave: 0, shortDay: 0, late: 0 },
    status: 'not_checked_in',
  },
  {
    name: 'rule-7 present',
    row: gridRow({
      record: record('2026-11-24T04:00:00.000Z', '2026-11-24T13:00:00.000Z'),
    }),
    counts: { checkedIn: 1, notCheckedIn: 0, onLeave: 0, shortDay: 0, late: 0 },
    status: 'checked_in',
  },
  {
    name: 'rule-7 late',
    row: gridRow({
      record: record('2026-11-24T04:15:00.000Z', '2026-11-24T13:00:00.000Z'),
    }),
    counts: { checkedIn: 1, notCheckedIn: 0, onLeave: 0, shortDay: 0, late: 1 },
    status: 'late',
  },
  {
    name: 'rule-7 short day',
    row: gridRow({
      record: record('2026-11-24T04:30:00.000Z', '2026-11-24T05:00:00.000Z'),
    }),
    counts: { checkedIn: 0, notCheckedIn: 0, onLeave: 0, shortDay: 1, late: 0 },
    status: 'short_day',
  },
  {
    name: 'rule-6 half-day leave',
    row: gridRow({ ctx: { leaveState: 'approved', leavePart: 'first_half' } }),
    counts: { checkedIn: 0, notCheckedIn: 0, onLeave: 1, shortDay: 0, late: 0 },
    status: 'on_leave',
  },
  {
    name: 'rule-3 worked on weekly off suppresses late',
    row: gridRow({
      ctx: { isWeeklyOff: true, isWorkingDay: false },
      record: record('2026-11-24T04:30:00.000Z'),
    }),
    counts: { checkedIn: 1, notCheckedIn: 0, onLeave: 0, shortDay: 0, late: 0 },
    status: 'checked_in',
  },
  {
    name: 'owner-adjudicated absent override is not checked in',
    row: gridRow({
      override: {
        employee_id: EMP,
        work_date: TODAY,
        status: 'absent',
        manual_checkin_at: null,
        manual_checkout_at: null,
      },
    }),
    counts: { checkedIn: 0, notCheckedIn: 1, onLeave: 0, shortDay: 0, late: 0 },
    status: 'not_checked_in',
  },
  {
    name: 'rule-10 today not checked in yet',
    row: gridRow(),
    counts: { checkedIn: 0, notCheckedIn: 1, onLeave: 0, shortDay: 0, late: 0 },
    status: 'not_checked_in',
  },
];

beforeEach(() => {
  mockGrid.mockReset();
});

describe('DashboardService.today partition invariants', () => {
  it.each(FIXTURES)(
    '$name keeps the bucket partition and late <= checkedIn',
    async ({ row, counts, status }) => {
      const result = await serviceOver([row]).today(owner, undefined);
      const c = result.counts;
      expect(c.tracked).toBe(1);
      expect(c.checkedIn + c.notCheckedIn + c.onLeave + c.shortDay).toBe(
        c.tracked,
      );
      expect(c.late).toBeLessThanOrEqual(c.checkedIn);
      expect(c).toMatchObject(counts);
      expect(result.employees[0].status).toBe(status);
    },
  );

  it('ignores not-tracked rows entirely (future start / module off)', async () => {
    const tracked = gridRow({
      record: record('2026-11-24T04:00:00.000Z', '2026-11-24T13:00:00.000Z'),
    });
    const untracked = gridRow({
      employeeId: '22222222-2222-4222-8222-222222222205',
      ctx: { tracked: false },
    });
    const result = await serviceOver([tracked, untracked]).today(
      owner,
      undefined,
    );
    expect(result.counts).toEqual({
      tracked: 1,
      checkedIn: 1,
      notCheckedIn: 0,
      late: 0,
      onLeave: 0,
      shortDay: 0,
    });
    expect(result.employees.map((e) => e.employeeId)).toEqual([EMP]);
  });
});
