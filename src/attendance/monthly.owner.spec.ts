import type { PoolClient } from 'pg';
import { Role } from '../common/enums/role.enum';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import type { DayGridRow } from '../common/day-status/grid-reader';
import type { DayContext } from '../common/day-status/day-context';
import { StorageService } from '../storage/storage.service';
import { MonthlyService } from './monthly';

/**
 * 19-3 owner monthly aggregation (D6): roster from enrolments overlapping
 * the range joined to TODAY's covering office, engine-grid summaries
 * (zero-row employees included), avatar presigning, and deterministic
 * name-then-id ordering with the office filter kept server-side.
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
const EMP_A1 = '22222222-2222-4222-8222-2222222222a1';
const EMP_A2 = '22222222-2222-4222-8222-2222222222a2';
const EMP_Z = '22222222-2222-4222-8222-2222222222e9';
const owner: RequestUser = {
  userId: OWNER,
  tenantId: TENANT,
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

function ctx(
  employeeId: string,
  workDate: string,
  tracked: boolean,
): DayContext {
  return {
    tenantId: TENANT,
    employeeId,
    workDate,
    timezone: 'Asia/Kolkata',
    trackedBase: tracked,
    tracked,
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
  };
}

function row(
  employeeId: string,
  workDate: string,
  over: { tracked?: boolean; present?: boolean } = {},
): DayGridRow {
  return {
    employeeId,
    workDate,
    today: TODAY,
    ctx: ctx(employeeId, workDate, over.tracked ?? true),
    record: over.present
      ? {
          employee_id: employeeId,
          work_date: workDate,
          checkin_at: `${workDate}T04:30:00.000Z`,
          checkout_at: `${workDate}T13:00:00.000Z`,
          checkin_distance_m: null,
          checkout_distance_m: null,
        }
      : null,
    override: null,
    hasUnackMockedAttempt: false,
    latestCorrection: null,
  };
}

function serviceOver(
  metas: Array<Record<string, unknown>>,
  queries: { sql: string; params: unknown[] }[],
): MonthlyService {
  const query = jest.fn((sql: string, params: unknown[] = []) => {
    queries.push({ sql, params });
    if (sql.includes('attendance_today'))
      return Promise.resolve({ rows: [{ today: TODAY }], rowCount: 1 });
    if (sql.includes('select distinct on (e.employee_id)'))
      return Promise.resolve({ rows: metas, rowCount: metas.length });
    throw new Error(`unexpected SQL: ${sql}`);
  });
  const pg = {
    withTransaction: async <T>(work: (client: PoolClient) => Promise<T>) =>
      work({ query } as unknown as PoolClient),
  } as unknown as PgPoolFactory;
  const storage = {
    presignReadUrl: jest.fn(async (key: string) => `signed:${key}`),
  } as unknown as StorageService;
  return new MonthlyService(
    pg,
    {} as unknown as SupabaseClientFactory,
    storage,
  );
}

beforeEach(() => {
  mockGrid.mockReset().mockResolvedValue([]);
});

describe('MonthlyService.forOwner', () => {
  it('answers an empty roster without calling the grid', async () => {
    const queries: { sql: string; params: unknown[] }[] = [];
    const result = await serviceOver([], queries).forOwner(
      owner,
      '2026-11-01',
      '2026-11-24',
    );
    expect(result).toEqual({
      from: '2026-11-01',
      to: '2026-11-24',
      today: TODAY,
      employees: [],
    });
    expect(mockGrid).not.toHaveBeenCalled();
  });

  it('aggregates engine rows, includes zero-row employees and sorts by name then id', async () => {
    const metas = [
      {
        employee_id: EMP_Z,
        employee_name: 'Zara',
        avatar_key: null,
        office_id: OFFICE_A,
        office_name: 'Andheri',
      },
      {
        employee_id: EMP_A2,
        employee_name: 'Asha',
        avatar_key: null,
        office_id: OFFICE_A,
        office_name: 'Andheri',
      },
      {
        employee_id: EMP_A1,
        employee_name: 'Asha',
        avatar_key: 'a.png',
        office_id: OFFICE_A,
        office_name: 'Andheri',
      },
    ];
    mockGrid.mockResolvedValue([
      row(EMP_A1, '2026-11-20', { present: true }),
      row(EMP_A1, '2026-11-21', { tracked: false }),
    ]);
    const result = await serviceOver(metas, []).forOwner(
      owner,
      '2026-11-01',
      '2026-11-24',
    );
    expect(result.employees.map((e) => e.employeeId)).toEqual([
      EMP_A1,
      EMP_A2,
      EMP_Z,
    ]);
    expect(result.employees[0]).toMatchObject({
      employeeName: 'Asha',
      avatarUrl: 'signed:a.png',
      officeId: OFFICE_A,
      officeName: 'Andheri',
      summary: {
        daysWorked: 1,
        halfDays: 0,
        lateCount: 1,
        leave: 0,
        weeklyOffs: 0,
        holidays: 0,
        workedOnHoliday: 0,
        absent: 0,
        checkoutMissing: 0,
      },
    });
    expect(result.employees[1].summary.daysWorked).toBe(0);
    expect(result.employees[2].avatarUrl).toBeNull();
    expect(mockGrid).toHaveBeenCalledWith(
      expect.anything(),
      TENANT,
      [EMP_Z, EMP_A2, EMP_A1],
      '2026-11-01',
      '2026-11-24',
    );
  });

  it('passes the today-covering office filter and range to the metas query', async () => {
    const queries: { sql: string; params: unknown[] }[] = [];
    const metas = [
      {
        employee_id: EMP_A1,
        employee_name: 'Asha',
        avatar_key: null,
        office_id: OFFICE_A,
        office_name: 'Andheri',
      },
    ];
    await serviceOver(metas, queries).forOwner(
      owner,
      '2026-11-01',
      '2026-11-24',
      OFFICE_A,
    );
    const metasQuery = queries.find((q) => q.sql.includes('distinct on'));
    expect(metasQuery?.params).toEqual([
      TENANT,
      TODAY,
      '[2026-11-01,2026-11-24]',
      OFFICE_A,
    ]);
  });
});
