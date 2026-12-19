import type { PoolClient } from 'pg';
import { HttpException, HttpStatus } from '@nestjs/common';
import { ErrorCode } from '../common/enums/error-code.enum';
import { Role } from '../common/enums/role.enum';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import type { DayContext } from '../common/day-status/day-context';
import type { RecordRow } from './check-in-out.records.repository';
import { CheckInOutService } from './check-in-out.service';
import { CheckInOutDto } from './dto/check-in-out.dto';

/**
 * Check-in/out race and broken-contract paths (16-1/16-2): an attempt
 * INSERT that loses the idempotency-key race on the rate-limited or
 * accepted path answers 409 without a second write; a tracked day without
 * an office pin and a missing read-back after a committed write both fail
 * loud with the pinned 500 bodies.
 */

const mockBuildDayContext = jest.fn();
jest.mock('./day-context.read', () => ({
  buildDayContext: (...args: unknown[]) => mockBuildDayContext(...args),
}));

const TENANT = '11111111-1111-4111-8111-111111111111';
const EMP = '22222222-2222-4222-8222-222222222222';
const OFFICE = 'b0000000-0000-4000-8000-0000000000a1';
const TODAY = '2026-11-24';

const tech: RequestUser = {
  userId: EMP,
  tenantId: TENANT,
  role: Role.EMPLOYEE,
  platformAdmin: false,
  rawJwt: 'jwt',
};

function dto(): CheckInOutDto {
  return Object.assign(new CheckInOutDto(), {
    latitude: 19.1,
    longitude: 72.8,
    accuracyM: 5,
    mocked: false,
    provider: 'gps',
    fixAgeMs: 100,
  });
}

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

const openRecord: RecordRow = {
  id: 'rec-1',
  work_date: TODAY,
  office_id: OFFICE,
  office_rules_id: 'rule-1',
  radius_m: 100,
  checkin_at: '2026-11-24T04:00:00.000Z',
  checkout_at: null,
};

function txOver(
  opts: {
    blockedUntil?: string | null;
    record?: RecordRow | null;
    insertRace?: boolean;
  } = {},
) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const query = jest.fn((sql: string, params: unknown[] = []) => {
    queries.push({ sql, params });
    if (sql.includes('attendance_lock'))
      return Promise.resolve({ rows: [], rowCount: 0 });
    if (sql.includes('attendance_today'))
      return Promise.resolve({ rows: [{ today: TODAY }], rowCount: 1 });
    if (sql.includes('insert into public.attendance_attempts')) {
      if (opts.insertRace) {
        const err = new Error('duplicate key') as Error & { code?: string };
        err.code = '23505';
        return Promise.reject(err);
      }
      return Promise.resolve({ rows: [{ id: 'attempt-1' }], rowCount: 1 });
    }
    if (sql.includes('request_id = $3'))
      return Promise.resolve({ rows: [], rowCount: 0 });
    if (sql.includes('max(blocked_until)'))
      return Promise.resolve({
        rows: [{ blocked_until: opts.blockedUntil ?? null }],
        rowCount: 1,
      });
    if (sql.includes('where employee_id = $1 and work_date = $2::date'))
      return Promise.resolve({
        rows: opts.record ? [opts.record] : [],
        rowCount: opts.record ? 1 : 0,
      });
    if (sql.includes('insert into public.attendance_records'))
      return Promise.resolve({ rows: [], rowCount: 1 });
    if (sql.includes('update public.attendance_records'))
      return Promise.resolve({ rows: [], rowCount: 1 });
    throw new Error(`unexpected SQL: ${sql}`);
  });
  return { tx: { query } as unknown as PoolClient, queries };
}

function serviceOver(tx: PoolClient): CheckInOutService {
  const pg = {
    withTransaction: async <T>(work: (client: PoolClient) => Promise<T>) =>
      work(tx),
  } as unknown as PgPoolFactory;
  return new CheckInOutService(pg);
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
  mockBuildDayContext.mockReset().mockResolvedValue(ctx());
});

describe('CheckInOutService attempt-id races', () => {
  it.each(['check_in', 'check_out'] as const)(
    'a rate-limited %s attempt race (23505) answers 409 duplicate',
    async (kind) => {
      const { tx, queries } = txOver({
        blockedUntil: '2026-11-24T05:00:00.000Z',
        insertRace: true,
      });
      const service = serviceOver(tx);
      const pending =
        kind === 'check_in'
          ? service.checkIn(tech, dto(), 'key-rate')
          : service.checkOut(tech, dto(), 'key-rate');
      await expectError(
        pending,
        409,
        ErrorCode.DUPLICATE_RESOURCE,
        'This confirmation key was already used',
      );
      expect(mockBuildDayContext).not.toHaveBeenCalled();
      expect(
        queries.filter((q) =>
          q.sql.includes('insert into public.attendance_attempts'),
        ),
      ).toHaveLength(1);
    },
  );

  it('an accepted check-in attempt race answers 409 duplicate and writes no record', async () => {
    const { tx, queries } = txOver({ insertRace: true });
    await expectError(
      serviceOver(tx).checkIn(tech, dto(), 'key-in'),
      409,
      ErrorCode.DUPLICATE_RESOURCE,
    );
    const attemptInsert = queries.find((q) =>
      q.sql.includes('insert into public.attendance_attempts'),
    );
    expect(attemptInsert?.params?.[3]).toBe('check_in');
    expect(attemptInsert?.params?.[4]).toBe('ok');
    expect(
      queries.some((q) =>
        q.sql.includes('insert into public.attendance_records'),
      ),
    ).toBe(false);
  });

  it('an accepted check-out attempt race answers 409 duplicate and updates no record', async () => {
    const { tx, queries } = txOver({
      insertRace: true,
      record: openRecord,
    });
    await expectError(
      serviceOver(tx).checkOut(tech, dto(), 'key-out'),
      409,
      ErrorCode.DUPLICATE_RESOURCE,
    );
    const attemptInsert = queries.find((q) =>
      q.sql.includes('insert into public.attendance_attempts'),
    );
    expect(attemptInsert?.params?.[3]).toBe('check_out');
    expect(attemptInsert?.params?.[4]).toBe('ok');
    expect(
      queries.some((q) => q.sql.includes('update public.attendance_records')),
    ).toBe(false);
  });
});

describe('CheckInOutService broken-contract failures', () => {
  it('500s on a tracked day without an office pin and writes no attempt', async () => {
    mockBuildDayContext.mockResolvedValue(
      ctx({
        officeId: null,
        officeName: null,
        officeLat: null,
        officeLng: null,
        radiusM: null,
      }),
    );
    const { tx, queries } = txOver();
    await expectError(
      serviceOver(tx).checkIn(tech, dto(), 'key-pin'),
      500,
      ErrorCode.INTERNAL_SERVER_ERROR,
      'Failed to resolve the office for check-in',
    );
    expect(
      queries.some((q) => q.sql.includes('insert into public.attendance_')),
    ).toBe(false);
  });

  it('500s when the record is missing after a committed check-in write', async () => {
    const { tx, queries } = txOver({ record: null });
    await expectError(
      serviceOver(tx).checkIn(tech, dto(), 'key-readback'),
      500,
      ErrorCode.INTERNAL_SERVER_ERROR,
      'Failed to read back the attendance record',
    );
    expect(
      queries.some((q) =>
        q.sql.includes('insert into public.attendance_records'),
      ),
    ).toBe(true);
    expect(
      queries.filter((q) =>
        q.sql.includes('where employee_id = $1 and work_date = $2::date'),
      ),
    ).toHaveLength(2);
  });
});
