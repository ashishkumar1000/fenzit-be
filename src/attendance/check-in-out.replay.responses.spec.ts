import type { PoolClient } from 'pg';
import { HttpException, HttpStatus } from '@nestjs/common';
import { ErrorCode } from '../common/enums/error-code.enum';
import type { DayContext } from '../common/day-status/day-context';
import type { AttemptRow } from './check-in-out.repository';
import type { RecordRow } from './check-in-out.records.repository';
import { replayResponse } from './check-in-out.replay';

/**
 * AD-6 same-kind replay (16-1/16-2): an ok attempt rebuilds the response
 * from its stored record and day context (missing record fails loud 500);
 * committed rejections replay with the live rate-limit block or the stored
 * too-far distance/radius.
 */

const mockBuild = jest.fn();
jest.mock('./day-context.read', () => ({
  buildDayContext: (...args: unknown[]) => mockBuild(...args),
}));

const TENANT = '11111111-1111-4111-8111-111111111111';
const EMP = '22222222-2222-4222-8222-222222222222';
const OFFICE = 'b0000000-0000-4000-8000-0000000000a1';

function attempt(over: Partial<AttemptRow> = {}): AttemptRow {
  return {
    id: 'attempt-1',
    kind: 'check_in',
    outcome: 'ok',
    distance_m: null,
    radius_m: null,
    blocked_until: null,
    attempted_at: '2026-11-24T04:15:00.000Z',
    ...over,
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

function ctx(): DayContext {
  return {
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
}

function txOver(
  opts: {
    recordByAttempt?: RecordRow | null;
    blockedUntil?: Date | string | null;
  } = {},
) {
  const query = jest.fn((sql: string) => {
    if (sql.includes('checkin_attempt_id = $1 or checkout_attempt_id = $1')) {
      const row = opts.recordByAttempt ?? null;
      return Promise.resolve({ rows: row ? [row] : [] });
    }
    if (sql.includes('select max(blocked_until) as blocked_until')) {
      return Promise.resolve({
        rows: [{ blocked_until: opts.blockedUntil ?? null }],
      });
    }
    return Promise.resolve({ rows: [] });
  });
  return { tx: { query } as unknown as PoolClient, query };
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
  mockBuild.mockReset().mockResolvedValue(ctx());
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('replayResponse — same kind', () => {
  it('ok check-in replay rebuilds the response from the stored record and day context', async () => {
    const stored = record({ checkout_at: null });
    const { tx } = txOver({ recordByAttempt: stored });
    const result = await replayResponse(tx, attempt(), EMP, TENANT, 'check_in');
    expect(result.rejection).toBeUndefined();
    expect(result.response).toEqual({
      workDate: '2026-11-24',
      checkinAt: '2026-11-24T09:45:00+05:30',
      lateMinutes: 15,
      isLate: true,
      dayContext: {
        isWeeklyOff: false,
        isHoliday: false,
        holidayName: null,
        isWorkingDay: true,
      },
    });
    expect(mockBuild).toHaveBeenCalledWith(tx, TENANT, EMP, '2026-11-24', true);
  });

  it('ok check-out replay rebuilds worked minutes and the early-checkout metric', async () => {
    const { tx } = txOver({ recordByAttempt: record() });
    const result = await replayResponse(
      tx,
      attempt({ kind: 'check_out', outcome: 'ok' }),
      EMP,
      TENANT,
      'check_out',
    );
    expect(result.response).toEqual({
      workDate: '2026-11-24',
      checkinAt: '2026-11-24T09:45:00+05:30',
      checkoutAt: '2026-11-24T16:30:00+05:30',
      workedMinutes: 405,
      earlyCheckout: true,
      earlyCheckoutMinutes: 120,
      dayContext: {
        isWeeklyOff: false,
        isHoliday: false,
        holidayName: null,
        isWorkingDay: true,
      },
    });
  });

  it('throws a 500 when an ok attempt has lost its record', async () => {
    const { tx } = txOver({ recordByAttempt: null });
    await expectError(
      replayResponse(tx, attempt(), EMP, TENANT, 'check_in'),
      500,
      ErrorCode.INTERNAL_SERVER_ERROR,
      'Failed to rebuild the attendance record',
    );
  });

  it('replays rate_limited with the live block remaining seconds', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-24T00:00:00Z'));
    const { tx } = txOver({ blockedUntil: '2026-11-24T00:00:30.000Z' });
    const result = await replayResponse(
      tx,
      attempt({ outcome: 'rate_limited' }),
      EMP,
      TENANT,
      'check_in',
    );
    const body = result.rejection?.getResponse() as Record<string, unknown>;
    expect(result.rejection?.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect(body['error_code']).toBe(ErrorCode.ATTENDANCE_RATE_LIMITED);
    expect(body['retryAfterSeconds']).toBe(30);
  });

  it('replays rate_limited with no live block using the minimum one-second answer', async () => {
    const { tx } = txOver({ blockedUntil: null });
    const result = await replayResponse(
      tx,
      attempt({ outcome: 'rate_limited' }),
      EMP,
      TENANT,
      'check_in',
    );
    const body = result.rejection?.getResponse() as Record<string, unknown>;
    expect(body['retryAfterSeconds']).toBe(1);
  });

  it('replays too_far with stored distance and radius', async () => {
    const { tx } = txOver();
    const result = await replayResponse(
      tx,
      attempt({ outcome: 'too_far', distance_m: 350.4, radius_m: 100 }),
      EMP,
      TENANT,
      'check_in',
    );
    const body = result.rejection?.getResponse() as Record<string, unknown>;
    expect(result.rejection?.getStatus()).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
    expect(body['error_code']).toBe(ErrorCode.ATTENDANCE_TOO_FAR);
    expect(body['distanceM']).toBe(350);
    expect(body['radiusM']).toBe(100);
    expect(body['message']).toContain('from your office');
  });
});
