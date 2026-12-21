import type { PoolClient } from 'pg';
import { HttpException } from '@nestjs/common';
import { Role } from '../common/enums/role.enum';
import { ErrorCode } from '../common/enums/error-code.enum';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import type { DayGridRow } from '../common/day-status/grid-reader';
import type { DayContext } from '../common/day-status/day-context';
import { StorageService } from '../storage/storage.service';
import { MonthlyService } from './monthly';

/**
 * 19-3 self monthly view (D6): AD-17 access gate (none -> 403), same
 * range/future guards, own grid summary, today-effective weekly-off
 * weekdays via the shared picker, and the next 10 scoped holidays within
 * the two-year window (empty holiday list skips the assignment read).
 */

const mockGrid = jest.fn();
jest.mock('../common/day-status/grid-reader', () => ({
  ...jest.requireActual('../common/day-status/grid-reader'),
  readDayStatusGrid: (...args: unknown[]) => mockGrid(...args),
}));

const TENANT = '11111111-1111-4111-8111-111111111111';
const TODAY = '2026-11-24';
const EMP = '22222222-2222-4222-8222-2222222222a1';
const OFFICE = 'b0000000-0000-4000-8000-0000000000a1';
const tech: RequestUser = {
  userId: EMP,
  tenantId: TENANT,
  role: Role.TECHNICIAN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

function presentRow(workDate: string): DayGridRow {
  const ctx: DayContext = {
    tenantId: TENANT,
    employeeId: EMP,
    workDate,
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
    workDate,
    today: TODAY,
    ctx,
    record: {
      employee_id: EMP,
      work_date: workDate,
      checkin_at: `${workDate}T04:30:00.000Z`,
      checkout_at: `${workDate}T13:00:00.000Z`,
      checkin_distance_m: null,
      checkout_distance_m: null,
    },
    override: null,
    hasUnackMockedAttempt: false,
    latestCorrection: null,
  };
}

type TxOptions = {
  today?: string;
  weeklyOffOverrides?: Array<Record<string, unknown>>;
  weeklyOffDefaults?: Array<Record<string, unknown>>;
  holidays?: Array<Record<string, unknown>>;
  assignments?: Array<Record<string, unknown>>;
};

function txOver(opts: TxOptions = {}) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const query = jest.fn((sql: string, params: unknown[] = []) => {
    queries.push({ sql, params });
    if (sql.includes('attendance_today'))
      return Promise.resolve({
        rows: [{ today: opts.today ?? TODAY }],
        rowCount: 1,
      });
    if (sql.includes('from public.attendance_weekly_off_overrides'))
      return Promise.resolve({
        rows: opts.weeklyOffOverrides ?? [],
        rowCount: 0,
      });
    if (sql.includes('from public.attendance_weekly_off_defaults'))
      return Promise.resolve({
        rows: opts.weeklyOffDefaults ?? [],
        rowCount: 0,
      });
    if (sql.includes('from public.holidays h'))
      return Promise.resolve({ rows: opts.holidays ?? [], rowCount: 0 });
    if (sql.includes('select employee_id::text, office_id::text, valid::text'))
      return Promise.resolve({ rows: opts.assignments ?? [], rowCount: 0 });
    throw new Error(`unexpected SQL: ${sql}`);
  });
  return { tx: { query } as unknown as PoolClient, queries };
}

function supabaseOver(result: { data: unknown; error: unknown }) {
  const maybeSingle = jest.fn().mockResolvedValue(result);
  const eq = jest.fn(() => ({ maybeSingle }));
  const select = jest.fn(() => ({ eq }));
  const from = jest.fn(() => ({ select }));
  return {
    factory: {
      createAdmin: () => ({ from }),
    } as unknown as SupabaseClientFactory,
  };
}

function serviceOver(
  tx: PoolClient,
  supabase: SupabaseClientFactory = supabaseOver({
    data: { user_id: EMP, access_state: 'active' },
    error: null,
  }).factory,
): MonthlyService {
  const pg = {
    withTransaction: async <T>(work: (client: PoolClient) => Promise<T>) =>
      work(tx),
  } as unknown as PgPoolFactory;
  const storage = {
    presignReadUrl: jest.fn(async (key: string) => `signed:${key}`),
  } as unknown as StorageService;
  return new MonthlyService(pg, supabase, storage);
}

async function expectError(
  promise: Promise<unknown>,
  status: number,
  code: string,
  message?: string,
) {
  const err = await promise.catch((e: unknown) => e);
  expect(err).toBeInstanceOf(HttpException);
  const ex = err as HttpException;
  expect(ex.getStatus()).toBe(status);
  const body = ex.getResponse() as { error_code: string; message: string };
  expect(body.error_code).toBe(code);
  if (message !== undefined) expect(body.message).toContain(message);
}

beforeEach(() => {
  mockGrid.mockReset().mockResolvedValue([]);
});

describe('MonthlyService.forMe', () => {
  it('runs the AD-17 access gate (none 403) and the future-date guard', async () => {
    const none = supabaseOver({
      data: { user_id: EMP, access_state: 'none' },
      error: null,
    });
    await expectError(
      serviceOver(txOver().tx, none.factory).forMe(
        tech,
        '2026-11-01',
        '2026-11-24',
      ),
      403,
      ErrorCode.ATTENDANCE_NOT_TRACKED,
    );
    expect(mockGrid).not.toHaveBeenCalled();

    await expectError(
      serviceOver(txOver().tx).forMe(tech, '2026-11-20', '2026-11-25'),
      422,
      ErrorCode.ATTENDANCE_INVALID_RANGE,
      'after today',
    );
  });

  it('returns own summary, effective weekly offs and the next 10 scoped holidays', async () => {
    mockGrid.mockResolvedValue([presentRow('2026-11-20')]);
    const holidays = [
      {
        id: 'h1',
        name: 'Other office holiday',
        description: null,
        scope: 'offices',
        officeIds: ['other-office'],
        holiday_date: '2026-12-01',
      },
      ...Array.from({ length: 11 }, (_, i) => {
        const n = i + 2;
        return {
          id: `h${n}`,
          name: `Holiday ${n}`,
          description: null,
          scope: i === 3 ? 'offices' : 'all',
          officeIds: i === 3 ? [OFFICE] : [],
          holiday_date: `2026-12-${String(n).padStart(2, '0')}`,
        };
      }),
    ];
    const { tx, queries } = txOver({
      weeklyOffOverrides: [{ valid: '[2026-01-01,)', days: [7, 6] }],
      weeklyOffDefaults: [{ valid: '[2026-01-01,)', days: [5] }],
      holidays,
      assignments: [
        { employee_id: EMP, office_id: OFFICE, valid: '[2026-01-01,)' },
      ],
    });
    const result = await serviceOver(tx).forMe(
      tech,
      '2026-11-01',
      '2026-11-24',
    );
    expect(result.from).toBe('2026-11-01');
    expect(result.today).toBe(TODAY);
    expect(result.summary.daysWorked).toBe(1);
    expect(result.summary.lateCount).toBe(1);
    expect(result.weeklyOffs).toEqual([6, 7]);
    expect(result.upcomingHolidays).toHaveLength(10);
    expect(result.upcomingHolidays[0]).toEqual({
      holidayDate: '2026-12-02',
      holidayName: 'Holiday 2',
    });
    expect(result.upcomingHolidays[4]).toEqual({
      holidayDate: '2026-12-06',
      holidayName: 'Holiday 6',
    });
    const dates = result.upcomingHolidays.map((h) => h.holidayDate);
    expect(dates).toContain('2026-12-05');
    expect(dates).not.toContain('2026-12-01');
    expect(dates).not.toContain('2026-12-12');
    expect(dates[dates.length - 1]).toBe('2026-12-11');
    expect(mockGrid).toHaveBeenCalledWith(
      expect.anything(),
      TENANT,
      [EMP],
      '2026-11-01',
      '2026-11-24',
    );
    const holidayQuery = queries.find((q) =>
      q.sql.includes('from public.holidays h'),
    );
    expect(holidayQuery?.params).toEqual([TENANT, TODAY, '2028-11-24']);
    const assignmentQuery = queries.find((q) =>
      q.sql.includes('select employee_id::text, office_id::text, valid::text'),
    );
    expect(assignmentQuery?.params).toEqual([
      TENANT,
      [EMP],
      '[2026-11-24,2026-12-12]',
    ]);
    const defaultsQuery = queries.find((q) =>
      q.sql.includes('from public.attendance_weekly_off_defaults'),
    );
    expect(defaultsQuery?.params).toEqual([TENANT, TODAY]);
  });

  it('clamps the two-year holiday window end on a leap day', async () => {
    mockGrid.mockResolvedValue([]);
    const { tx, queries } = txOver({
      today: '2028-02-29',
      weeklyOffDefaults: [{ valid: '[2026-01-01,)', days: [5] }],
      holidays: [],
    });
    const result = await serviceOver(tx).forMe(
      tech,
      '2028-02-01',
      '2028-02-29',
    );
    expect(result.today).toBe('2028-02-29');
    const holidayQuery = queries.find((q) =>
      q.sql.includes('from public.holidays h'),
    );
    expect(holidayQuery?.params).toEqual([TENANT, '2028-02-29', '2030-02-28']);
  });

  it('short-circuits the assignments read when there are no holidays in the window', async () => {
    const { tx, queries } = txOver({
      weeklyOffDefaults: [{ valid: '[2026-01-01,)', days: [5] }],
      holidays: [],
      assignments: [
        { employee_id: EMP, office_id: OFFICE, valid: '[2026-01-01,)' },
      ],
    });
    const result = await serviceOver(tx).forMe(
      tech,
      '2026-11-01',
      '2026-11-24',
    );
    expect(result.weeklyOffs).toEqual([5]);
    expect(result.upcomingHolidays).toEqual([]);
    expect(
      queries.some((q) =>
        q.sql.includes(
          'select employee_id::text, office_id::text, valid::text',
        ),
      ),
    ).toBe(false);
  });
});
