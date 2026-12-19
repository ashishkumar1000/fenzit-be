import type { PoolClient } from 'pg';
import { HttpException, HttpStatus } from '@nestjs/common';
import { ErrorCode } from '../common/enums/error-code.enum';
import type { AttemptRow } from './check-in-out.repository';
import type { RecordRow } from './check-in-out.records.repository';
import { replayResponse } from './check-in-out.replay';

/**
 * AD-6 burned-key replay (16-1/16-2): a key from the OTHER button answers
 * from the current state without writing — check-in -> already_checked_in
 * when a record exists, check-out -> not_checked_in without a record or
 * already_checked_out on a closed record, otherwise 409 duplicate_resource.
 */

const TENANT = '11111111-1111-4111-8111-111111111111';
const EMP = '22222222-2222-4222-8222-222222222222';
const OFFICE = 'b0000000-0000-4000-8000-0000000000a1';

function attempt(kind: AttemptRow['kind'] = 'check_in'): AttemptRow {
  return {
    id: 'attempt-1',
    kind,
    outcome: 'ok',
    distance_m: null,
    radius_m: null,
    blocked_until: null,
    attempted_at: '2026-11-24T04:15:00.000Z',
  };
}

function record(over: Partial<RecordRow> = {}): RecordRow {
  return {
    id: 'rec-1',
    work_date: '2026-11-24',
    office_id: OFFICE,
    office_rules_id: 'rule-1',
    radius_m: 100,
    checkin_at: '2026-11-24T04:15:00.000Z',
    checkout_at: '2026-11-24T11:00:00.000Z',
    ...over,
  };
}

function txOver(recordByDate: RecordRow | null) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const query = jest.fn((sql: string, params: unknown[] = []) => {
    queries.push({ sql, params });
    if (sql.includes('attendance_today'))
      return Promise.resolve({ rows: [{ today: '2026-11-24' }] });
    if (sql.includes('where employee_id = $1 and work_date = $2::date'))
      return Promise.resolve({ rows: recordByDate ? [recordByDate] : [] });
    throw new Error(`unexpected SQL: ${sql}`);
  });
  return { tx: { query } as unknown as PoolClient, queries };
}

async function rejectionOf(
  recordByDate: RecordRow | null,
  attemptKind: AttemptRow['kind'],
  kind: AttemptRow['kind'],
) {
  const { tx, queries } = txOver(recordByDate);
  const result = await replayResponse(
    tx,
    attempt(attemptKind),
    EMP,
    TENANT,
    kind,
  );
  expect(result.response).toBeUndefined();
  expect(result.rejection).toBeInstanceOf(HttpException);
  const writes = queries.filter((q) =>
    /\b(insert|update|delete)\b/i.test(q.sql),
  );
  expect(writes).toEqual([]);
  return result.rejection as HttpException;
}

describe('replayResponse — a burned key from the other button', () => {
  it('check-in replay of a check-out key answers 409 already_checked_in when a record exists', async () => {
    const rejection = await rejectionOf(record(), 'check_out', 'check_in');
    expect(rejection.getStatus()).toBe(HttpStatus.CONFLICT);
    expect((rejection.getResponse() as { error_code: string }).error_code).toBe(
      ErrorCode.ATTENDANCE_ALREADY_CHECKED_IN,
    );
  });

  it('check-in with no record yet cannot take the burned key and answers 409 duplicate', async () => {
    const rejection = await rejectionOf(null, 'check_out', 'check_in');
    expect(rejection.getStatus()).toBe(HttpStatus.CONFLICT);
    expect((rejection.getResponse() as { error_code: string }).error_code).toBe(
      ErrorCode.DUPLICATE_RESOURCE,
    );
    expect((rejection.getResponse() as { message: string }).message).toContain(
      'already used',
    );
  });

  it('check-out replay of a check-in key maps missing record to not_checked_in', async () => {
    const rejection = await rejectionOf(null, 'check_in', 'check_out');
    expect(rejection.getStatus()).toBe(HttpStatus.CONFLICT);
    expect((rejection.getResponse() as { error_code: string }).error_code).toBe(
      ErrorCode.ATTENDANCE_NOT_CHECKED_IN,
    );
    expect((rejection.getResponse() as { message: string }).message).toBe(
      'Check in before checking out',
    );
  });

  it('check-out replay with an already-closed record answers already_checked_out', async () => {
    const rejection = await rejectionOf(
      record({ checkout_at: '2026-11-24T11:00:00.000Z' }),
      'check_in',
      'check_out',
    );
    expect(rejection.getStatus()).toBe(HttpStatus.CONFLICT);
    expect((rejection.getResponse() as { error_code: string }).error_code).toBe(
      ErrorCode.ATTENDANCE_ALREADY_CHECKED_OUT,
    );
  });

  it('check-out replay with an open record still answers duplicate (burned key cannot write)', async () => {
    const rejection = await rejectionOf(
      record({ checkout_at: null }),
      'check_in',
      'check_out',
    );
    expect((rejection.getResponse() as { error_code: string }).error_code).toBe(
      ErrorCode.DUPLICATE_RESOURCE,
    );
  });
});
