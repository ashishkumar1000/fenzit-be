import type { PoolClient } from 'pg';
import { HttpException, HttpStatus } from '@nestjs/common';
import { ErrorCode } from '../common/enums/error-code.enum';
import type { DayContext } from '../common/day-status/day-context';
import type { AttemptLocation } from './check-in-out.repository';
import {
  duplicateKeyRejection,
  rejectCommitted,
  rejectWithLadder,
} from './check-in-out.rejections';

/**
 * Committed-rejection idempotency race (spec D15): when the attempt INSERT
 * loses the UNIQUE (tenant_id, request_id) race (23505 -> insertAttempt
 * returns null), both rejection helpers answer the pinned 409
 * DUPLICATE_RESOURCE body and write no second row.
 */

const TENANT = '11111111-1111-4111-8111-111111111111';
const EMP = '22222222-2222-4222-8222-222222222222';
const OFFICE = 'b0000000-0000-4000-8000-0000000000a1';

const ctx: DayContext = {
  tenantId: TENANT,
  employeeId: EMP,
  workDate: '2026-11-24',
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

const location: AttemptLocation = {
  latitude: 19.1,
  longitude: 72.8,
  accuracyM: 5,
  distanceM: 350,
  radiusM: 100,
  mocked: false,
  provider: 'gps',
  fixAgeMs: 100,
};

function racingTx() {
  const queries: { sql: string; params: unknown[] }[] = [];
  const query = jest.fn(async (sql: string, params: unknown[] = []) => {
    queries.push({ sql, params });
    if (sql.includes('insert into public.attendance_attempts')) {
      const err = new Error('duplicate key') as Error & { code?: string };
      err.code = '23505';
      throw err;
    }
    throw new Error(`unexpected SQL: ${sql}`);
  });
  return { tx: { query } as unknown as PoolClient, queries };
}

function expectDuplicateRejection(rejection: HttpException) {
  expect(rejection).toBeInstanceOf(HttpException);
  expect(rejection.getStatus()).toBe(HttpStatus.CONFLICT);
  expect((rejection.getResponse() as { error_code: string }).error_code).toBe(
    ErrorCode.DUPLICATE_RESOURCE,
  );
  expect((rejection.getResponse() as { message: string }).message).toBe(
    'This confirmation key was already used',
  );
}

describe('check-in/out rejection key races (D15)', () => {
  it('duplicateKeyRejection pins 409 DUPLICATE_RESOURCE and its message', () => {
    expectDuplicateRejection(duplicateKeyRejection('check_in'));
    expectDuplicateRejection(duplicateKeyRejection('check_out'));
  });

  it('rejectWithLadder returns the duplicate rejection when the attempt insert loses the race', async () => {
    const { tx, queries } = racingTx();
    const rejection = await rejectWithLadder(tx, {
      tenantId: TENANT,
      employeeId: EMP,
      requestId: 'key-1',
      kind: 'check_in',
      rejection: 'too_far',
      ctx,
      location,
    });
    expectDuplicateRejection(rejection);
    expect(queries).toHaveLength(1);
    expect(queries[0].sql).toContain('insert into public.attendance_attempts');
    expect(queries[0].params?.[4]).toBe('too_far');
  });

  it('rejectCommitted returns the duplicate rejection when the attempt insert loses the race', async () => {
    const { tx, queries } = racingTx();
    const rejection = await rejectCommitted(
      tx,
      EMP,
      TENANT,
      'key-2',
      'check_out',
      {
        outcome: 'already_checked_out',
        location,
        officeName: 'Andheri',
      },
    );
    expectDuplicateRejection(rejection);
    expect(queries).toHaveLength(1);
    expect(queries[0].sql).toContain('insert into public.attendance_attempts');
    expect(queries[0].params?.[4]).toBe('already_checked_out');
  });
});
