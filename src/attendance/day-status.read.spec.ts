import type { PoolClient } from 'pg';
import { HttpException, HttpStatus } from '@nestjs/common';
import { Role } from '../common/enums/role.enum';
import { ErrorCode } from '../common/enums/error-code.enum';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import type { DayGridRow } from '../common/day-status/grid-reader';
import type { DayContext } from '../common/day-status/day-context';
import { DayStatusesService, validateDayStatusRange } from './day-status.read';

/**
 * Day-statuses read contracts (18-1): the 62-day range validation, owner
 * 404-no-leak vs me AD-17 gate, the tenant-today fallback, and the
 * leaveRequestId seam threading the covering leave_requests.id onto the
 * wire row (day-status.read.ts -> toDayStatusRow).
 */

const mockEmployeeExists = jest.fn();
const mockReadDayStatusGrid = jest.fn();
const mockTenantToday = jest.fn();

jest.mock('./leave.repository', () => ({
  ...jest.requireActual('./leave.repository'),
  employeeExistsInTenant: (...args: unknown[]) => mockEmployeeExists(...args),
}));
jest.mock('../common/day-status/grid-reader', () => ({
  ...jest.requireActual('../common/day-status/grid-reader'),
  readDayStatusGrid: (...args: unknown[]) => mockReadDayStatusGrid(...args),
}));
jest.mock('./enrolments.repository', () => ({
  ...jest.requireActual('./enrolments.repository'),
  tenantToday: (...args: unknown[]) => mockTenantToday(...args),
}));

const TENANT = '11111111-1111-4111-8111-111111111111';
const EMP = '22222222-2222-4222-8222-222222222222';
const OWNER = '55555555-5555-4555-8555-555555555555';
const LEAVE_ID = '99999999-9999-4999-8999-999999999999';
const OFFICE = 'b0000000-0000-4000-8000-0000000000a1';

const owner: RequestUser = {
  userId: OWNER,
  tenantId: TENANT,
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};
const tech: RequestUser = {
  userId: EMP,
  tenantId: TENANT,
  role: Role.TECHNICIAN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

function supabaseOver(result: { data: unknown; error: unknown }) {
  const maybeSingle = jest.fn().mockResolvedValue(result);
  const eq = jest.fn(() => ({ maybeSingle }));
  const select = jest.fn(() => ({ eq }));
  const from = jest.fn(() => ({ select }));
  return {
    factory: {
      createAdmin: () => ({ from }),
    } as unknown as SupabaseClientFactory,
    from,
  };
}

function serviceOver(
  tx: PoolClient,
  supabase: SupabaseClientFactory = supabaseOver({
    data: { user_id: EMP, access_state: 'active' },
    error: null,
  }).factory,
): DayStatusesService {
  const pg = {
    withTransaction: async <T>(work: (client: PoolClient) => Promise<T>) =>
      work(tx),
  } as unknown as PgPoolFactory;
  return new DayStatusesService(pg, supabase);
}

function gridRow(workDate: string, leaveRequestId: string | null): DayGridRow {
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
    leaveState: leaveRequestId ? 'approved' : null,
    leavePart: leaveRequestId ? 'full_day' : null,
    leaveRequestId,
  };
  return {
    employeeId: EMP,
    workDate,
    today: '2026-11-24',
    ctx,
    record: null,
    override: null,
    hasUnackMockedAttempt: false,
    latestCorrection: null,
  };
}

const tx = { query: jest.fn() } as unknown as PoolClient;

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
  mockEmployeeExists.mockReset().mockResolvedValue(true);
  mockReadDayStatusGrid.mockReset().mockResolvedValue([]);
  mockTenantToday.mockReset().mockResolvedValue('2026-11-24');
});

describe('validateDayStatusRange', () => {
  it('validates format, order and the inclusive 62-day cap', () => {
    expect(validateDayStatusRange('2026-11-01', '2026-11-24')).toEqual({
      ok: true,
    });
    expect(validateDayStatusRange('bad', '2026-11-24')).toEqual({
      ok: false,
      message: 'Dates must be in YYYY-MM-DD format',
    });
    expect(validateDayStatusRange('2026-11-24', '2026-11-01')).toEqual({
      ok: false,
      message: 'The end date cannot be before the start date',
    });
    expect(validateDayStatusRange('2026-01-01', '2026-03-03')).toEqual({
      ok: true,
    });
    expect(validateDayStatusRange('2026-01-01', '2026-03-04')).toEqual({
      ok: false,
      message: 'A day-status range covers at most 62 days',
    });
  });
});

describe('DayStatusesService owner/me reads', () => {
  it('owner rejects a malformed date with 422 before any read', async () => {
    await expectError(
      Promise.resolve().then(() =>
        serviceOver(tx).listForOwner(owner, EMP, '2026/11/01', '2026-11-24'),
      ),
      422,
      ErrorCode.ATTENDANCE_INVALID_RANGE,
      'YYYY-MM-DD',
    );
    expect(mockEmployeeExists).not.toHaveBeenCalled();
    expect(mockReadDayStatusGrid).not.toHaveBeenCalled();
  });

  it('owner threads the covering leaveRequestId onto the wire row', async () => {
    mockReadDayStatusGrid.mockResolvedValue([gridRow('2026-11-20', LEAVE_ID)]);
    const result = await serviceOver(tx).listForOwner(
      owner,
      EMP,
      '2026-11-20',
      '2026-11-20',
    );
    expect(result.days[0]).toMatchObject({
      workDate: '2026-11-20',
      status: 'leave',
      leaveRequestId: LEAVE_ID,
    });
  });

  it('me requires a tenant and validates the range before the transaction', async () => {
    await expectError(
      Promise.resolve().then(() =>
        serviceOver(tx).listMine(
          { ...tech, tenantId: null },
          '2026-11-01',
          '2026-11-24',
        ),
      ),
      400,
      ErrorCode.VALIDATION_ERROR,
      'Company setup required',
    );
    await expectError(
      Promise.resolve().then(() =>
        serviceOver(tx).listMine(tech, '2026-11-24', '2026-11-01'),
      ),
      422,
      ErrorCode.ATTENDANCE_INVALID_RANGE,
      'before the start date',
    );
    expect(mockReadDayStatusGrid).not.toHaveBeenCalled();
  });

  it('me reads own grid rows with history_only access and falls back to tenantToday', async () => {
    const supabase = supabaseOver({
      data: { user_id: EMP, access_state: 'history_only' },
      error: null,
    });
    mockReadDayStatusGrid.mockResolvedValue([gridRow('2026-11-20', null)]);
    const result = await serviceOver(tx, supabase.factory).listMine(
      tech,
      '2026-11-20',
      '2026-11-20',
    );
    expect(result).toMatchObject({ from: '2026-11-20', to: '2026-11-20' });
    expect(result.days[0]).toMatchObject({
      workDate: '2026-11-20',
      leaveRequestId: null,
    });
    expect(mockReadDayStatusGrid).toHaveBeenCalledWith(
      tx,
      TENANT,
      [EMP],
      '2026-11-20',
      '2026-11-20',
    );

    mockReadDayStatusGrid.mockResolvedValueOnce([]);
    const empty = await serviceOver(tx, supabase.factory).listMine(
      tech,
      '2026-11-20',
      '2026-11-24',
    );
    expect(empty.today).toBe('2026-11-24');
    expect(empty.days).toEqual([]);
    expect(mockTenantToday).toHaveBeenCalledWith(tx, TENANT);
  });
});
