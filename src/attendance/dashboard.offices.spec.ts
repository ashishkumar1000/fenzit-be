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
 * 19-2 office filter and registry: tiles/rows filter by TODAY's covering
 * office while the picker reports every office its full-scope stats; an
 * unknown well-formed office answers zeros (200, never 404); an empty
 * candidate set skips grid/contact reads.
 */

const mockGrid = jest.fn();
jest.mock('../common/day-status/grid-reader', () => ({
  ...jest.requireActual('../common/day-status/grid-reader'),
  readDayStatusGrid: (...args: unknown[]) => mockGrid(...args),
}));

const TENANT = '11111111-1111-4111-8111-111111111111';
const OWNER = '55555555-5555-4555-8555-555555555555';
const TODAY = '2026-11-24';
const OFFICE_A = 'b0000000-0000-4000-8000-0000000000a1';
const OFFICE_B = 'b0000000-0000-4000-8000-0000000000b2';
const OFFICE_C = 'b0000000-0000-4000-8000-0000000000c3';
const E_ONE = '22222222-2222-4222-8222-222222222201';
const E_TWO = '22222222-2222-4222-8222-222222222202';
const E_THREE = '22222222-2222-4222-8222-222222222203';
const owner: RequestUser = {
  userId: OWNER,
  tenantId: TENANT,
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

function ctx(employeeId: string, over: Partial<DayContext> = {}): DayContext {
  return {
    tenantId: TENANT,
    employeeId,
    workDate: TODAY,
    timezone: 'Asia/Kolkata',
    trackedBase: true,
    tracked: true,
    enableDayGraceBlocks: false,
    officeId: OFFICE_A,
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
    ctx: ctx(employeeId, over.ctx ?? {}),
    record: over.record ?? null,
    override: null,
    hasUnackMockedAttempt: false,
    latestCorrection: null,
  };
}

function record(employeeId: string): DayGridRow['record'] {
  return {
    employee_id: employeeId,
    work_date: TODAY,
    checkin_at: '2026-11-24T04:00:00.000Z',
    checkout_at: '2026-11-24T13:00:00.000Z',
    checkin_distance_m: null,
    checkout_distance_m: null,
  };
}

function txOver(
  rows: DayGridRow[],
  offices: Array<{ id: string; name: string }>,
) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const query = jest.fn((sql: string, params: unknown[] = []) => {
    queries.push({ sql, params });
    if (sql.includes('attendance_today'))
      return Promise.resolve({ rows: [{ today: TODAY }] });
    if (sql.includes('select distinct a.employee_id')) {
      return Promise.resolve({
        rows: rows.map((r) => ({ employee_id: r.employeeId })),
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
    if (
      sql.includes('from public.attendance_offices') &&
      sql.includes('order by name')
    ) {
      return Promise.resolve({ rows: offices });
    }
    if (sql.includes('from public.leave_request_days d'))
      return Promise.resolve({ rows: [], rowCount: 0 });
    if (sql.includes('from public.tenants'))
      return Promise.resolve({ rows: [{ timezone: 'Asia/Kolkata' }] });
    if (sql.includes('from public.attendance_records r'))
      return Promise.resolve({ rows: [], rowCount: 0 });
    if (sql.includes('from public.attendance_attempts'))
      return Promise.resolve({ rows: [], rowCount: 0 });
    throw new Error(`unexpected SQL: ${sql}`);
  });
  return { tx: { query } as unknown as PoolClient, queries };
}

function serviceOver(tx: PoolClient): DashboardService {
  const pg = {
    withTransaction: async <T>(work: (client: PoolClient) => Promise<T>) =>
      work(tx),
  } as unknown as PgPoolFactory;
  const storage = {
    presignReadUrl: jest.fn(async (key: string) => `signed:${key}`),
  } as unknown as StorageService;
  return new DashboardService(pg, new DashboardFlagReads(), storage);
}

const OFFICES = [
  { id: OFFICE_A, name: 'Andheri' },
  { id: OFFICE_B, name: 'Bandra' },
  { id: OFFICE_C, name: 'Colaba' },
];

beforeEach(() => {
  mockGrid.mockReset();
});

describe('DashboardService.today office scope', () => {
  const rows = [
    gridRow(E_ONE, {
      ctx: { officeId: OFFICE_A, officeName: 'Andheri' },
      record: record(E_ONE),
    }),
    gridRow(E_TWO, {
      ctx: { officeId: OFFICE_A, officeName: 'Andheri' },
    }),
    gridRow(E_THREE, {
      ctx: { officeId: OFFICE_B, officeName: 'Bandra' },
      record: record(E_THREE),
    }),
  ];

  it('filters tiles by office but reports every office its own full-scope stats', async () => {
    mockGrid.mockResolvedValue(rows);
    const { tx, queries } = txOver(rows, OFFICES);
    const result = await serviceOver(tx).today(owner, OFFICE_A);
    expect(result.counts).toMatchObject({
      tracked: 2,
      checkedIn: 1,
      notCheckedIn: 1,
      shortDay: 0,
    });
    expect(result.employees.map((e) => e.employeeId)).toEqual([E_ONE, E_TWO]);
    expect(result.offices).toEqual([
      { id: OFFICE_A, name: 'Andheri', tracked: 2, checkedIn: 1 },
      { id: OFFICE_B, name: 'Bandra', tracked: 1, checkedIn: 1 },
      { id: OFFICE_C, name: 'Colaba', tracked: 0, checkedIn: 0 },
    ]);
    const checkoutQuery = queries.find((q) =>
      q.sql.includes('from public.attendance_records r'),
    );
    expect(checkoutQuery?.params).toEqual([TENANT, TODAY, OFFICE_A]);
    const fakeQuery = queries.find((q) =>
      q.sql.includes('from public.attendance_attempts'),
    );
    expect(fakeQuery?.params).toEqual([
      TENANT,
      TODAY,
      OFFICE_A,
      'Asia/Kolkata',
    ]);
  });

  it('an unknown well-formed office answers zeros and empty rows, never 404', async () => {
    mockGrid.mockResolvedValue(rows);
    const { tx } = txOver(rows, OFFICES);
    const result = await serviceOver(tx).today(owner, OFFICE_C);
    expect(result.counts).toEqual({
      tracked: 0,
      checkedIn: 0,
      notCheckedIn: 0,
      late: 0,
      onLeave: 0,
      shortDay: 0,
    });
    expect(result.employees).toEqual([]);
    expect(result.offices).toEqual([
      { id: OFFICE_A, name: 'Andheri', tracked: 2, checkedIn: 1 },
      { id: OFFICE_B, name: 'Bandra', tracked: 1, checkedIn: 1 },
      { id: OFFICE_C, name: 'Colaba', tracked: 0, checkedIn: 0 },
    ]);
  });

  it('tracks an employee with no office assignment without creating null-office stats', async () => {
    const unassigned = gridRow(E_ONE, {
      ctx: { officeId: null, officeName: null },
    });
    mockGrid.mockResolvedValue([unassigned]);
    const { tx } = txOver([unassigned], OFFICES);
    const result = await serviceOver(tx).today(owner, undefined);
    expect(result.counts).toMatchObject({
      tracked: 1,
      checkedIn: 0,
      notCheckedIn: 1,
    });
    expect(result.employees[0]).toMatchObject({
      employeeId: E_ONE,
      officeName: null,
    });
    expect(result.offices).toEqual(
      OFFICES.map((o) => ({ ...o, tracked: 0, checkedIn: 0 })),
    );
  });

  it('skips grid and contact reads for an empty candidate set', async () => {
    const { tx, queries } = txOver([], OFFICES);
    const result = await serviceOver(tx).today(owner, undefined);
    expect(result.counts.tracked).toBe(0);
    expect(result.offices).toEqual(
      OFFICES.map((o) => ({ ...o, tracked: 0, checkedIn: 0 })),
    );
    expect(mockGrid).not.toHaveBeenCalled();
    expect(
      queries.some((q) => q.sql.includes('select id, name, country_code')),
    ).toBe(false);
  });
});
