import type { PoolClient } from 'pg';
import { HttpException, HttpStatus } from '@nestjs/common';
import { ErrorCode } from '../common/enums/error-code.enum';
import { PG_OVERLAP_CONSTRAINT } from './leave.constants';
import { insertInitialLeaveDays } from './leave-transition';

/**
 * D7's documented overlap backstop for the apply-path day INSERT: a 23505
 * on the leave-overlap partial unique index maps to 409 LEAVE_OVERLAP and
 * writes no event/notification; any other constraint violation rethrows
 * the original error untouched.
 */

const TENANT = '11111111-1111-4111-8111-111111111111';
const EMPLOYEE = '22222222-2222-4222-8222-222222222222';
const REQUEST_DB_ID = '77777777-7777-4777-8777-777777777777';

const input = {
  tenantId: TENANT,
  employeeId: EMPLOYEE,
  requestId: '11111111-1111-4111-8111-111111111112',
  leaveRequestDbId: REQUEST_DB_ID,
  cause: 'apply' as const,
  actorId: EMPLOYEE,
  reason: 'Trip',
  notification: {
    recipientIds: ['admin-1'],
    payload: { startDate: '2026-10-01', endDate: '2026-10-01', workingDays: 1 },
  },
  dates: ['2026-10-01'],
  initialState: 'pending' as const,
};

function txThrowingOnInsert(error: unknown) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const query = jest.fn((sql: string, params: unknown[] = []) => {
    queries.push({ sql, params });
    if (sql.includes('insert into public.leave_request_days'))
      return Promise.reject(error);
    if (sql.includes('attendance_lock_employee'))
      return Promise.resolve({ rows: [], rowCount: 0 });
    throw new Error(`unexpected SQL: ${sql}`);
  });
  return { tx: { query } as unknown as PoolClient, queries };
}

describe('insertInitialLeaveDays overlap backstop (D7)', () => {
  it('maps the overlap unique violation to 409 LEAVE_OVERLAP without writing the event tail', async () => {
    const violation = Object.assign(new Error('duplicate key'), {
      code: '23505',
      constraint: PG_OVERLAP_CONSTRAINT,
    });
    const { tx, queries } = txThrowingOnInsert(violation);

    const err = await insertInitialLeaveDays(tx, input).catch(
      (e: unknown) => e as HttpException,
    );

    expect(err).toBeInstanceOf(HttpException);
    expect(err.getStatus()).toBe(HttpStatus.CONFLICT);
    expect((err.getResponse() as { error_code: string }).error_code).toBe(
      ErrorCode.LEAVE_OVERLAP,
    );
    expect((err.getResponse() as { message: string }).message).toBe(
      'You already have a leave request covering one of these dates',
    );
    expect(queries.map((q) => q.sql)).toHaveLength(2);
    expect(
      queries.some((q) => q.sql.includes('insert into public.leave_events')),
    ).toBe(false);
  });

  it('rethrows the original error when 23505 comes from another constraint', async () => {
    const other = Object.assign(new Error('other unique violation'), {
      code: '23505',
      constraint: 'some_other_constraint',
    });
    const { tx, queries } = txThrowingOnInsert(other);

    await expect(insertInitialLeaveDays(tx, input)).rejects.toBe(other);
    expect(
      queries.some((q) => q.sql.includes('insert into public.leave_events')),
    ).toBe(false);
  });
});
