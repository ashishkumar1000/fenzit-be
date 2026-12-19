import type { PoolClient } from 'pg';
import { Role } from '../common/enums/role.enum';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import type { DayGridRow } from '../common/day-status/grid-reader';
import type { DayContext } from '../common/day-status/day-context';
import { StorageService } from '../storage/storage.service';
import { bucketOfOutcome, DashboardService } from './dashboard';
import { DashboardFlagReads } from './dashboard-flags';

/**
 * 19-2 pulse rows and the shared bucket classifier: the four-bucket
 * classifier contract and the Live Team Pulse row details/ordering
 * (anomalies first, contact/phone/avatar, instants, late minutes, leave
 * part, worked minutes).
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
const E_LATE = '22222222-2222-4222-8222-222222222201';
const E_LEAVE = '22222222-2222-4222-8222-222222222202';
const E_SHORT = '22222222-2222-4222-8222-222222222203';
const E_IN = '22222222-2222-4222-8222-222222222204';
const E_OUT = '22222222-2222-4222-8222-222222222205';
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
    employeeId: E_OUT,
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
  employeeId: string,
  checkinAt: string,
  checkoutAt: string | null = null,
): DayGridRow['record'] {
  return {
    employee_id: employeeId,
    work_date: TODAY,
    checkin_at: checkinAt,
    checkout_at: checkoutAt,
    checkin_distance_m: null,
    checkout_distance_m: null,
  };
}

function gridRow(
  employeeId: string,
  over: {
    ctx?: Partial<DayContext>;
    record?: DayGridRow['record'];
  } = {},
): DayGridRow {
  return {
    employeeId,
    workDate: TODAY,
    today: TODAY,
    ctx: ctx({ employeeId, ...(over.ctx ?? {}) }),
    record: over.record ?? null,
    override: null,
    hasUnackMockedAttempt: false,
    latestCorrection: null,
  };
}

function serviceOver(
  rows: DayGridRow[],
  contacts: Array<Record<string, unknown>>,
  leaveParts: Array<{ employee_id: string; part: string }>,
): DashboardService {
  mockGrid.mockResolvedValue(rows);
  const query = jest.fn((sql: string) => {
    if (sql.includes('attendance_today'))
      return Promise.resolve({ rows: [{ today: TODAY }] });
    if (sql.includes('select distinct a.employee_id')) {
      return Promise.resolve({
        rows: rows.map((r) => ({ employee_id: r.employeeId })),
      });
    }
    if (sql.includes('select id, name, country_code, phone_number, avatar_key'))
      return Promise.resolve({ rows: contacts });
    if (sql.includes('from public.leave_request_days d'))
      return Promise.resolve({ rows: leaveParts });
    if (sql.includes('from public.attendance_offices'))
      return Promise.resolve({ rows: [], rowCount: 0 });
    if (sql.includes('from public.tenants'))
      return Promise.resolve({ rows: [{ timezone: 'Asia/Kolkata' }] });
    if (sql.includes('from public.attendance_records r'))
      return Promise.resolve({ rows: [], rowCount: 0 });
    if (sql.includes('from public.attendance_attempts'))
      return Promise.resolve({ rows: [], rowCount: 0 });
    throw new Error(`unexpected SQL: ${sql}`);
  });
  const pg = {
    withTransaction: async <T>(work: (client: PoolClient) => Promise<T>) =>
      work({ query } as unknown as PoolClient),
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
  mockGrid.mockReset();
});

describe('bucketOfOutcome classifier', () => {
  it('maps presence, leave, rule-7 short days and everything else', () => {
    const outcome = (status: string, workedMinutes: number | null = null) =>
      ({ status, workedMinutes }) as never;
    for (const status of [
      'in_progress',
      'present',
      'half_day',
      'worked_on_holiday',
    ]) {
      expect(bucketOfOutcome(outcome(status), null)).toBe('checked_in');
    }
    for (const status of ['leave', 'half_day_leave']) {
      expect(bucketOfOutcome(outcome(status), null)).toBe('on_leave');
    }
    expect(bucketOfOutcome(outcome('absent', 30), null)).toBe('short_day');
    expect(bucketOfOutcome(outcome('absent', 30), 'absent')).toBe(
      'not_checked_in',
    );
    expect(bucketOfOutcome(outcome('absent'), null)).toBe('not_checked_in');
    expect(bucketOfOutcome(outcome('weekly_off'), null)).toBe('not_checked_in');
  });
});

describe('DashboardService.today pulse rows', () => {
  it('sorts anomalies-first and carries contact, instant, leave-part and avatar details', async () => {
    const rows = [
      gridRow(E_OUT),
      gridRow(E_IN, {
        ctx: { isWeeklyOff: true, isWorkingDay: false },
        record: record(E_IN, '2026-11-24T04:30:00.000Z'),
      }),
      gridRow(E_SHORT, {
        record: record(
          E_SHORT,
          '2026-11-24T04:30:00.000Z',
          '2026-11-24T05:00:00.000Z',
        ),
      }),
      gridRow(E_LEAVE, {
        ctx: { leaveState: 'approved', leavePart: 'first_half' },
      }),
      gridRow(E_LATE, {
        record: record(
          E_LATE,
          '2026-11-24T04:15:00.000Z',
          '2026-11-24T13:00:00.000Z',
        ),
      }),
    ];
    const contacts = [
      {
        id: E_LATE,
        name: 'Zara',
        country_code: '+91',
        phone_number: '9000000001',
        avatar_key: 'avatars/a.png',
      },
      {
        id: E_LEAVE,
        name: 'Mira',
        country_code: '+91',
        phone_number: '9000000002',
        avatar_key: 'bad',
      },
      {
        id: E_SHORT,
        name: 'Asha',
        country_code: '+91',
        phone_number: '9000000003',
        avatar_key: null,
      },
      {
        id: E_IN,
        name: 'Ben',
        country_code: '',
        phone_number: '9000000004',
        avatar_key: null,
      },
    ];
    const result = await serviceOver(rows, contacts, [
      { employee_id: E_LEAVE, part: 'first_half' },
    ]).today(owner, undefined);
    expect(result.employees.map((e) => [e.employeeName, e.status])).toEqual([
      ['Zara', 'late'],
      ['Mira', 'on_leave'],
      ['Asha', 'short_day'],
      ['Ben', 'checked_in'],
      ['Unknown employee', 'not_checked_in'],
    ]);
    expect(result.counts).toMatchObject({
      tracked: 5,
      checkedIn: 2,
      notCheckedIn: 1,
      onLeave: 1,
      shortDay: 1,
      late: 1,
    });
    const [late, leave, short, present, out] = result.employees;
    expect(late).toMatchObject({
      phone: '+91 9000000001',
      avatarUrl: 'signed:avatars/a.png',
      checkInAt: '2026-11-24T04:15:00.000Z',
      checkoutAt: '2026-11-24T13:00:00.000Z',
      lateMinutes: 15,
      workedMinutes: 525,
      leavePart: null,
    });
    expect(leave).toMatchObject({
      avatarUrl: null,
      leavePart: 'first_half',
      checkInAt: null,
      lateMinutes: null,
    });
    expect(short).toMatchObject({ status: 'short_day', workedMinutes: 30 });
    expect(present).toMatchObject({
      status: 'checked_in',
      phone: null,
      checkInAt: '2026-11-24T04:30:00.000Z',
      checkoutAt: null,
      lateMinutes: null,
    });
    expect(out).toMatchObject({
      phone: null,
      avatarUrl: null,
      checkInAt: null,
      checkoutAt: null,
    });
  });
});
