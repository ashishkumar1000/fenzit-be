import type { PoolClient } from 'pg';
import { HttpException } from '@nestjs/common';
import { ErrorCode } from '../common/enums/error-code.enum';
import { buildDayContext } from './day-context.read';

/**
 * day-context.read.ts (16-1): the SQL half of the AD-22 day context. Pins
 * the AD-7 fail-loud timezone contract and the leaveRequestId seam —
 * the covering active leave's leave_requests.id must land on DayContext
 * (the uuid the leave views/cancel carry), not a boolean or part label.
 */

const TENANT = '11111111-1111-4111-8111-111111111111';
const EMP = '22222222-2222-4222-8222-222222222222';
const OFFICE = 'b0000000-0000-4000-8000-0000000000a1';
const LEAVE_ID = '99999999-9999-4999-8999-999999999999';
const WORK_DATE = '2026-11-20';

function txOver(opts: { timezone?: string | null; leave?: unknown } = {}) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const query = jest.fn((sql: string, params: unknown[] = []) => {
    queries.push({ sql, params });
    if (sql.includes('from public.tenants')) {
      const timezone =
        opts.timezone === undefined ? 'Asia/Kolkata' : opts.timezone;
      return Promise.resolve({
        rows: timezone ? [{ timezone }] : [],
        rowCount: timezone ? 1 : 0,
      });
    }
    if (sql.includes('from public.attendance_settings')) {
      return Promise.resolve({
        rows: [{ enabled: true, setup_completed_at: '2026-01-01T00:00:00Z' }],
        rowCount: 1,
      });
    }
    if (sql.includes('from public.attendance_enrolments')) {
      return Promise.resolve({
        rows: [{ valid: '[2026-01-01,)', enabled_at: '2026-01-01T00:00:00Z' }],
        rowCount: 1,
      });
    }
    if (sql.includes('from public.attendance_office_assignments')) {
      return Promise.resolve({
        rows: [
          {
            office_id: OFFICE,
            office_name: 'Andheri',
            office_lat: 19.1,
            office_lng: 72.8,
            radius_m: 100,
          },
        ],
        rowCount: 1,
      });
    }
    if (
      sql.includes('from public.attendance_weekly_off_overrides') ||
      sql.includes('from public.attendance_weekly_off_defaults')
    ) {
      return Promise.resolve({ rows: [], rowCount: 0 });
    }
    if (sql.includes('from public.holidays h')) {
      return Promise.resolve({ rows: [], rowCount: 0 });
    }
    if (sql.includes('from public.attendance_office_rules')) {
      return Promise.resolve({
        rows: [
          {
            id: 'rule-1',
            valid: '[2026-01-01,)',
            start_time: '09:30:00',
            end_time: '18:30:00',
            late_cutoff_minutes: 0,
            full_day_hours: 8,
            half_day_hours: 4,
          },
        ],
        rowCount: 1,
      });
    }
    if (sql.includes('from public.leave_request_days d')) {
      return Promise.resolve({
        rows: opts.leave ? [opts.leave] : [],
        rowCount: opts.leave ? 1 : 0,
      });
    }
    throw new Error(`unexpected SQL: ${sql}`);
  });
  return { tx: { query } as unknown as PoolClient, queries };
}

describe('buildDayContext', () => {
  it('fails loud with 500 when the tenant timezone cannot be resolved', async () => {
    const { tx, queries } = txOver({ timezone: null });
    const err = await buildDayContext(tx, TENANT, EMP, WORK_DATE, false).catch(
      (e: unknown) => e as HttpException,
    );
    expect(err).toBeInstanceOf(HttpException);
    expect(err.getStatus()).toBe(500);
    expect((err.getResponse() as { error_code: string }).error_code).toBe(
      ErrorCode.INTERNAL_SERVER_ERROR,
    );
    expect((err.getResponse() as { message: string }).message).toContain(
      'Failed to resolve day context',
    );
    const tenantQuery = queries.find((q) =>
      q.sql.includes('from public.tenants'),
    );
    expect(tenantQuery?.sql).toContain('where id = $1');
    expect(tenantQuery?.params).toEqual([TENANT]);
  });

  it('threads the covering leave_requests.id and part onto the day context', async () => {
    const { tx, queries } = txOver({
      leave: {
        state: 'approved',
        part: 'full_day',
        leave_request_db_id: LEAVE_ID,
        request_id: 'LR-1',
      },
    });
    const ctx = await buildDayContext(tx, TENANT, EMP, WORK_DATE, false);
    expect(ctx).toMatchObject({
      tenantId: TENANT,
      employeeId: EMP,
      workDate: WORK_DATE,
      timezone: 'Asia/Kolkata',
      officeId: OFFICE,
      officeName: 'Andheri',
      tracked: true,
      startMinute: 570,
      endMinute: 1110,
      midpointMinute: 840,
      fullDayMinutes: 480,
      halfDayMinutes: 240,
      leaveState: 'approved',
      leavePart: 'full_day',
      leaveRequestId: LEAVE_ID,
    });
    const binding = (fragment: string) =>
      queries.find((q) => q.sql.includes(fragment));
    expect(binding('from public.tenants')?.params).toEqual([TENANT]);
    const settings = binding('from public.attendance_settings');
    expect(settings?.sql).toContain('where tenant_id = $1');
    expect(settings?.params).toEqual([TENANT]);
    expect(binding('from public.attendance_enrolments')?.params).toEqual([
      EMP,
      WORK_DATE,
    ]);
    expect(
      binding('from public.attendance_office_assignments')?.params,
    ).toEqual([EMP, WORK_DATE]);
    expect(
      binding('from public.attendance_weekly_off_overrides')?.params,
    ).toEqual([EMP, WORK_DATE]);
    expect(
      binding('from public.attendance_weekly_off_defaults')?.params,
    ).toEqual([TENANT, WORK_DATE]);
    expect(binding('from public.holidays h')?.params).toEqual([
      TENANT,
      WORK_DATE,
    ]);
    expect(binding('from public.attendance_office_rules')?.params).toEqual([
      OFFICE,
      WORK_DATE,
    ]);
    expect(binding('from public.leave_request_days d')?.params).toEqual([
      EMP,
      WORK_DATE,
    ]);
  });

  it('answers a null leaveRequestId when no active leave covers the date', async () => {
    const { tx, queries } = txOver();
    const ctx = await buildDayContext(tx, TENANT, EMP, WORK_DATE, false);
    expect(ctx.leaveState).toBeNull();
    expect(ctx.leavePart).toBeNull();
    expect(ctx.leaveRequestId).toBeNull();
    expect(
      queries.find((q) => q.sql.includes('from public.leave_request_days d'))
        ?.params,
    ).toEqual([EMP, WORK_DATE]);
  });
});
