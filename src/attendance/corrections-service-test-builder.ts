import type { PoolClient } from 'pg';
import { HttpException } from '@nestjs/common';
import { Role } from '../common/enums/role.enum';
import type { PgPoolFactory } from '../common/pg/pg-pool.factory';
import type { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import type { DayGridRow } from '../common/day-status/grid-reader';
import { CorrectionsService } from './corrections.service';

/**
 * Shared local test fixture for the CorrectionsService specs: the mocked
 * payroll/grid/repository boundaries, the strict SQL-router tx fake, the
 * real-typed grid row and the error assertion helper. Test-only (the
 * `-test-builder.ts` suffix keeps it out of Jest/coverage).
 */

export const CORRECTIONS_TENANT = '11111111-1111-4111-8111-111111111111';
export const CORRECTIONS_EMPLOYEE = '22222222-2222-4222-8222-222222222222';
export const CORRECTIONS_OWNER_ID = '55555555-5555-4555-8555-555555555555';
export const CORRECTIONS_WORK_DATE = '2026-11-20';

export const correctionsOwner: RequestUser = {
  userId: CORRECTIONS_OWNER_ID,
  tenantId: CORRECTIONS_TENANT,
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

export const mockPayroll = jest.fn();
export const mockGrid = jest.fn();
export const mockUpsert = jest.fn();
export const mockInsert = jest.fn();
export const mockSoftDelete = jest.fn();
export const mockAck = jest.fn();
export const mockFindHistory = jest.fn();

jest.mock('./payroll-date-gate', () => ({
  ...jest.requireActual('./payroll-date-gate'),
  assertPayrollDateEditable: (...args: unknown[]) => mockPayroll(...args),
}));
jest.mock('../common/day-status/grid-reader', () => ({
  ...jest.requireActual('../common/day-status/grid-reader'),
  readDayStatusGrid: (...args: unknown[]) => mockGrid(...args),
}));
jest.mock('./corrections.repository', () => ({
  ...jest.requireActual('./corrections.repository'),
  upsertOverride: (...args: unknown[]) => mockUpsert(...args),
  insertCorrection: (...args: unknown[]) => mockInsert(...args),
  softDeleteOverride: (...args: unknown[]) => mockSoftDelete(...args),
  ackAttempts: (...args: unknown[]) => mockAck(...args),
  findCorrectionHistory: (...args: unknown[]) => mockFindHistory(...args),
}));

export function txOver(
  opts: {
    exists?: string;
    memberStatus?: string;
    subjectIsOwner?: boolean;
    timezone?: string | null;
    now?: string;
  } = {},
) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const query = jest.fn(async (sql: string, params: unknown[] = []) => {
    queries.push({ sql, params });
    if (sql.includes('attendance_lock_employee')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('count(*)::text as n from public.memberships')) {
      return {
        rows: [{ n: opts.exists ?? '1' }],
        rowCount: 1,
      };
    }
    if (sql.includes('select status from public.memberships')) {
      return {
        rows: [{ status: opts.memberStatus ?? 'active' }],
        rowCount: 1,
      };
    }
    if (sql.includes('from public.memberships m')) {
      return {
        rows: [
          {
            user_id: CORRECTIONS_EMPLOYEE,
            manager_id: null,
            role: 'employee',
            is_owner: opts.subjectIsOwner ?? false,
            status: 'active',
            disabled: false,
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes('from public.tenants')) {
      const timezone =
        opts.timezone === undefined ? 'Asia/Kolkata' : opts.timezone;
      return {
        rows: timezone ? [{ timezone }] : [],
        rowCount: timezone ? 1 : 0,
      };
    }
    if (sql.includes('select now() as now')) {
      return {
        rows: [{ now: new Date(opts.now ?? '2026-11-24T00:00:00.000Z') }],
        rowCount: 1,
      };
    }
    throw new Error(`unexpected SQL: ${sql}`);
  });
  return { tx: { query } as unknown as PoolClient, queries };
}

export function gridRow(over: Partial<DayGridRow> = {}): DayGridRow {
  const ctx = {
    tenantId: CORRECTIONS_TENANT,
    employeeId: CORRECTIONS_EMPLOYEE,
    workDate: CORRECTIONS_WORK_DATE,
    timezone: 'Asia/Kolkata',
    trackedBase: true,
    tracked: true,
    enableDayGraceBlocks: false,
    officeId: null,
    officeName: null,
    officeLat: null,
    officeLng: null,
    radiusM: null,
    officeRulesId: null,
    startMinute: 570,
    endMinute: 1110,
    midpointMinute: null,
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
    ...(over.ctx ?? {}),
  };
  return {
    employeeId: CORRECTIONS_EMPLOYEE,
    workDate: CORRECTIONS_WORK_DATE,
    today: '2026-11-24',
    record: null,
    override: null,
    hasUnackMockedAttempt: false,
    latestCorrection: null,
    ...over,
    ctx,
  };
}

export function supabaseOver(
  result: { data: unknown; error: unknown } = {
    data: {
      user_id: CORRECTIONS_EMPLOYEE,
      access_state: 'active',
    },
    error: null,
  },
) {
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

export function serviceOver(
  tx: PoolClient,
  supabase: SupabaseClientFactory = supabaseOver().factory,
): CorrectionsService {
  const pool = {
    withTransaction: async <T>(work: (client: PoolClient) => Promise<T>) =>
      work(tx),
  };
  return new CorrectionsService(pool as unknown as PgPoolFactory, supabase);
}

export async function expectError(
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
  return ex;
}

export function resetCorrectionsMocks(): void {
  mockPayroll.mockReset().mockResolvedValue(undefined);
  mockGrid.mockReset().mockResolvedValue([gridRow()]);
  mockUpsert.mockReset().mockResolvedValue(undefined);
  mockInsert.mockReset().mockResolvedValue({
    created_at: '2026-11-24T10:00:00.000Z',
  });
  mockSoftDelete.mockReset().mockResolvedValue(1);
  mockAck.mockReset().mockResolvedValue(0);
  mockFindHistory.mockReset().mockResolvedValue([]);
}
