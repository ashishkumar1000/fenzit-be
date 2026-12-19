import type { PoolClient } from 'pg';
import { HttpException, HttpStatus } from '@nestjs/common';
import { Role } from '../common/enums/role.enum';
import { ErrorCode } from '../common/enums/error-code.enum';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import {
  DayStatusesService,
  requireAttendanceReadAccess,
} from './day-status.read';
import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * AD-17 attendance read access gate: none/absent -> 403
 * ATTENDANCE_NOT_TRACKED, history_only stays readable, and a failed access
 * view read fails loud with the pinned 500 body.
 */

const TENANT = '11111111-1111-4111-8111-111111111111';
const EMP = '22222222-2222-4222-8222-222222222222';
const tech: RequestUser = {
  userId: EMP,
  tenantId: TENANT,
  role: Role.TECHNICIAN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const mockReadDayStatusGrid = jest.fn();
jest.mock('../common/day-status/grid-reader', () => ({
  ...jest.requireActual('../common/day-status/grid-reader'),
  readDayStatusGrid: (...args: unknown[]) => mockReadDayStatusGrid(...args),
}));

function supabaseOver(result: { data: unknown; error: unknown }) {
  const maybeSingle = jest.fn().mockResolvedValue(result);
  const eq = jest.fn((_column: string, _value: string) => ({ maybeSingle }));
  const select = jest.fn(() => ({ eq }));
  const from = jest.fn(() => ({ select }));
  return {
    admin: { from } as unknown as SupabaseClient,
    factory: {
      createAdmin: () => ({ from }),
    } as unknown as SupabaseClientFactory,
    from,
    eq,
  };
}

function serviceOver(supabase: SupabaseClientFactory): DayStatusesService {
  const pg = {
    withTransaction: async <T>(work: (client: PoolClient) => Promise<T>) =>
      work({ query: jest.fn() } as unknown as PoolClient),
  } as unknown as PgPoolFactory;
  return new DayStatusesService(pg, supabase);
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
  mockReadDayStatusGrid.mockReset().mockResolvedValue([]);
});

describe('AD-17 attendance read access gate', () => {
  it('me 403s when the access state is none', async () => {
    const supabase = supabaseOver({
      data: { user_id: EMP, access_state: 'none' },
      error: null,
    });
    await expectError(
      serviceOver(supabase.factory).listMine(tech, '2026-11-01', '2026-11-24'),
      403,
      ErrorCode.ATTENDANCE_NOT_TRACKED,
      'Attendance is not active for you yet',
    );
    expect(mockReadDayStatusGrid).not.toHaveBeenCalled();
  });

  it('me 403s when no access row exists and 500s when the read errors', async () => {
    const missing = supabaseOver({ data: null, error: null });
    await expectError(
      serviceOver(missing.factory).listMine(tech, '2026-11-01', '2026-11-24'),
      403,
      ErrorCode.ATTENDANCE_NOT_TRACKED,
    );
    const broken = supabaseOver({ data: null, error: { message: 'boom' } });
    await expectError(
      serviceOver(broken.factory).listMine(tech, '2026-11-01', '2026-11-24'),
      500,
      ErrorCode.INTERNAL_SERVER_ERROR,
      'Failed to read access state',
    );
    expect(mockReadDayStatusGrid).not.toHaveBeenCalled();
  });

  it('requires device-probe queries on the user id and admits history_only', async () => {
    const supabase = supabaseOver({
      data: { user_id: EMP, access_state: 'history_only' },
      error: null,
    });
    await expect(
      requireAttendanceReadAccess(supabase.admin, EMP),
    ).resolves.toBeUndefined();
    expect(supabase.from).toHaveBeenCalledWith('attendance_access_state');
    expect(supabase.eq).toHaveBeenCalledWith('user_id', EMP);
  });
});
