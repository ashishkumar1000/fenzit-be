import type { PoolClient } from 'pg';
import { HttpException } from '@nestjs/common';
import { Role } from '../common/enums/role.enum';
import { ErrorCode } from '../common/enums/error-code.enum';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { LeaveService } from './leave.service';

/**
 * FR-15 employee cancel own-retry vs conflict (D6/D7): with no actionable
 * days left, only the employee's own prior `employee_cancel` event returns
 * 200 (the rebuilt view); another cause or another actor answers 409
 * LEAVE_NOT_CANCELLABLE; an actionable cancel returns the view with
 * cancelledDates.
 */

const TENANT = '11111111-1111-4111-8111-111111111111';
const EMPLOYEE = '22222222-2222-4222-8222-222222222222';
const ADMIN = '33333333-3333-4333-8333-333333333333';
const ADMIN_2 = '44444444-4444-4444-8444-444444444444';
const REQ_DB_ID = '55555555-5555-4555-8555-555555555555';
const TODAY = '2026-09-29';

const REQUEST_ROW = {
  id: REQ_DB_ID,
  tenant_id: TENANT,
  employee_id: EMPLOYEE,
  request_id: '11111111-1111-4111-8111-111111111112',
  start_date: '2026-09-29',
  end_date: '2026-09-30',
  part: 'full_day',
  reason: 'Family function',
  created_by: EMPLOYEE,
  created_at: new Date('2026-09-28T10:00:00Z'),
};

const DAYS = [
  { leave_date: '2026-09-29', state: 'approved' },
  { leave_date: '2026-09-30', state: 'approved' },
];

const employee: RequestUser = {
  userId: EMPLOYEE,
  tenantId: TENANT,
  role: Role.EMPLOYEE,
  platformAdmin: false,
  rawJwt: 'jwt',
};

function txOver(
  opts: {
    sourceDays?: Array<{ leave_date: string; state: string }>;
    lastEvent?: { cause: string; actor_id: string | null } | null;
  } = {},
) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const query = jest.fn(async (sql: string, params: unknown[] = []) => {
    queries.push({ sql, params });
    if (sql.includes('attendance_lock')) return { rows: [], rowCount: 0 };
    if (sql.includes('attendance_today'))
      return { rows: [{ today: TODAY }], rowCount: 1 };
    if (sql.includes('select now() as now'))
      return {
        rows: [{ now: new Date('2026-09-29T03:30:00.000Z') }],
        rowCount: 1,
      };
    if (sql.includes('select timezone from public.tenants'))
      return { rows: [{ timezone: 'Asia/Kolkata' }], rowCount: 1 };
    if (sql.includes('from public.leave_requests') && sql.includes('id = $2'))
      return { rows: [REQUEST_ROW], rowCount: 1 };
    if (
      sql.includes('from public.leave_request_days') &&
      sql.includes('state = any($2::text[])')
    ) {
      return {
        rows: opts.sourceDays ?? [],
        rowCount: (opts.sourceDays ?? []).length,
      };
    }
    if (
      sql.includes('from public.leave_request_days') &&
      sql.includes('where leave_request_id = $1') &&
      sql.includes('order by leave_date')
    ) {
      return { rows: DAYS, rowCount: DAYS.length };
    }
    if (sql.includes('from public.leave_request_days d'))
      return { rows: [], rowCount: 0 };
    if (sql.includes('from public.leave_events'))
      return {
        rows: opts.lastEvent ? [opts.lastEvent] : [],
        rowCount: opts.lastEvent ? 1 : 0,
      };
    if (sql.includes('attendance_settings'))
      return {
        rows: [{ setup_completed_at: new Date(), enabled: true }],
        rowCount: 1,
      };
    if (sql.includes('from public.attendance_enrolments'))
      return {
        rows: [{ valid: '[2026-01-01,)', enabled_at: '2026-01-01T04:00:00Z' }],
        rowCount: 1,
      };
    if (sql.includes('from public.attendance_office_assignments'))
      return {
        rows: [
          {
            office_id: 'office-1',
            office_name: 'HQ',
            office_lat: 12.97,
            office_lng: 77.59,
            radius_m: 100,
            employee_id: EMPLOYEE,
            valid: '[2026-01-01,)',
          },
        ],
        rowCount: 1,
      };
    if (sql.includes('weekly_off_overrides')) return { rows: [], rowCount: 0 };
    if (sql.includes('weekly_off_defaults')) return { rows: [], rowCount: 0 };
    if (sql.includes('from public.holidays h'))
      return { rows: [], rowCount: 0 };
    if (sql.includes('attendance_office_rules'))
      return {
        rows: [
          {
            id: 'rule-1',
            valid: '[2026-01-01,)',
            start_time: '09:00:00',
            end_time: '18:00:00',
            late_cutoff_minutes: 0,
            full_day_hours: 8,
            half_day_hours: 4,
          },
        ],
        rowCount: 1,
      };
    if (sql.includes('payroll_month_locks')) return { rows: [], rowCount: 0 };
    if (sql.includes('pg_advisory_xact_lock_shared'))
      return { rows: [], rowCount: 0 };
    if (sql.includes('update public.leave_request_days')) {
      const dates = params?.[2] as string[];
      return {
        rows: dates.map((leave_date) => ({ leave_date })),
        rowCount: dates.length,
      };
    }
    if (sql.includes('insert into public.leave_events'))
      return { rows: [], rowCount: 1 };
    if (sql.includes('insert into public.notifications'))
      return { rows: [], rowCount: 1 };
    if (sql.includes('select u.name'))
      return { rows: [{ name: 'Arya' }], rowCount: 1 };
    if (
      sql.includes('from public.memberships m') &&
      sql.includes('m.manager_id')
    ) {
      return {
        rows: [
          {
            user_id: ADMIN,
            manager_id: null,
            role: 'company_admin',
            is_owner: false,
            status: 'active',
            disabled: false,
          },
          {
            user_id: ADMIN_2,
            manager_id: null,
            role: 'company_admin',
            is_owner: false,
            status: 'active',
            disabled: false,
          },
          {
            user_id: EMPLOYEE,
            manager_id: null,
            role: 'employee',
            is_owner: false,
            status: 'active',
            disabled: false,
          },
        ],
        rowCount: 3,
      };
    }
    if (sql.includes("m.role = 'company_admin'"))
      return {
        rows: [{ user_id: ADMIN }, { user_id: ADMIN_2 }],
        rowCount: 2,
      };
    throw new Error(`unexpected SQL: ${sql}`);
  });
  const tx = { query } as unknown as PoolClient;
  const pg = {
    withTransaction: async <T>(work: (client: PoolClient) => Promise<T>) =>
      work(tx),
  } as unknown as PgPoolFactory;
  return { service: new LeaveService(pg), queries };
}

async function rejectionOf(promise: Promise<unknown>) {
  const err = await promise.catch((e: unknown) => e);
  expect(err).toBeInstanceOf(HttpException);
  const ex = err as HttpException;
  return {
    status: ex.getStatus(),
    body: ex.getResponse() as Record<string, unknown>,
  };
}

describe('LeaveService.cancel own-retry and conflict branches', () => {
  it('own employee_cancel retry with no actionable days returns the rebuilt view', async () => {
    const { service, queries } = txOver({
      sourceDays: [],
      lastEvent: { cause: 'employee_cancel', actor_id: EMPLOYEE },
    });
    const result = await service.cancel(employee, REQ_DB_ID);
    expect(result.id).toBe(REQ_DB_ID);
    expect(result.cancelledDates).toBeUndefined();
    expect(
      queries.some((q) => q.sql.includes('update public.leave_request_days')),
    ).toBe(false);
  });

  it.each([
    ['another cause by the same actor', 'approve', EMPLOYEE],
    ['the same cause by another actor', 'employee_cancel', 'another-actor'],
  ])(
    'no actionable days with %s answers 409 LEAVE_NOT_CANCELLABLE',
    async (_label, cause, actorId) => {
      const { service, queries } = txOver({
        sourceDays: [],
        lastEvent: { cause, actor_id: actorId },
      });
      const { status, body } = await rejectionOf(
        service.cancel(employee, REQ_DB_ID),
      );
      expect(status).toBe(409);
      expect(body['error_code']).toBe(ErrorCode.LEAVE_NOT_CANCELLABLE);
      expect(body['message']).toBe('No future dates left to cancel');
      expect(
        queries.some((q) => q.sql.includes('update public.leave_request_days')),
      ).toBe(false);
    },
  );

  it('actionable cancel returns the view carrying cancelledDates and notifies admins', async () => {
    const { service, queries } = txOver({
      sourceDays: [
        { leave_date: '2026-09-30', state: 'approved' },
        { leave_date: '2026-10-01', state: 'approved' },
      ],
    });
    const result = await service.cancel(employee, REQ_DB_ID);
    expect(result.id).toBe(REQ_DB_ID);
    expect(result.cancelledDates).toEqual(['2026-09-30', '2026-10-01']);
    const update = queries.find((q) =>
      q.sql.includes('update public.leave_request_days'),
    );
    expect(update?.params?.[0]).toBe('cancelled');
    expect(update?.params?.[2]).toEqual(['2026-09-30', '2026-10-01']);
    const notifications = queries.filter((q) =>
      q.sql.includes('insert into public.notifications'),
    );
    expect(notifications.map((n) => n.params?.[1])).toEqual([ADMIN, ADMIN_2]);
  });
});
