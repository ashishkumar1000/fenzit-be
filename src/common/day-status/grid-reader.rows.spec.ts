import type { PoolClient } from 'pg';
import { readDayStatusGrid } from './grid-reader';

/**
 * Success-path assembly for the shared day-status grid reader: the tx stub
 * records (sql, params) and routes by table, pinning every bound filter,
 * SQL tenant/date predicate and entity mapping.
 */

const TENANT = '11111111-1111-4111-8111-111111111111';
const EMP_1 = '22222222-2222-4222-8222-222222222222';
const EMP_2 = '33333333-3333-4333-8333-333333333333';
const OFFICE = 'b0000000-0000-4000-8000-0000000000e2';
const FROM = '2026-09-28';
const TO = '2026-09-29';
const RANGE = `[${FROM},${TO}]`;
const EMPLOYEES = [EMP_1, EMP_2];

type ScriptedRows = Record<string, unknown[]>;
type QueryCall = { table: string; sql: string; params: unknown[] };

function fakeTx(rows: ScriptedRows) {
  const calls: QueryCall[] = [];
  const query = jest.fn(async (sql: string, params: unknown[] = []) => {
    const table = TABLES.find((needle) => sql.includes(needle));
    if (!table) throw new Error(`unexpected SQL: ${sql}`);
    if (!(table in rows)) throw new Error(`unexpected table access: ${table}`);
    calls.push({ table, sql, params });
    return { rows: rows[table] };
  });
  return { tx: { query } as unknown as PoolClient, query, calls };
}

const TABLES = [
  'attendance_today',
  'from public.tenants',
  'from public.attendance_settings',
  'from public.attendance_enrolments',
  'from public.attendance_office_assignments',
  'from public.attendance_weekly_off_overrides',
  'from public.attendance_weekly_off_defaults',
  'from public.holidays h',
  'from public.attendance_office_rules',
  'from public.attendance_records',
  'from public.attendance_attempts',
  'from public.leave_request_days',
  'from public.attendance_day_overrides',
  'from public.attendance_corrections c',
] as const;

const RANGE_BOUND = [TENANT, EMPLOYEES, RANGE];
const DATE_BOUND = [TENANT, EMPLOYEES, FROM, TO];

/** Expected parameter bindings per query (tenant, employees, dates). */
const EXPECTED_PARAMS: Record<string, unknown[]> = {
  attendance_today: [TENANT],
  'from public.tenants': [TENANT],
  'from public.attendance_settings': [TENANT],
  'from public.attendance_enrolments': RANGE_BOUND,
  'from public.attendance_office_assignments': RANGE_BOUND,
  'from public.attendance_weekly_off_overrides': RANGE_BOUND,
  'from public.attendance_weekly_off_defaults': [TENANT, RANGE],
  'from public.holidays h': [TENANT, FROM, TO],
  'from public.attendance_office_rules': [[OFFICE], RANGE],
  'from public.attendance_records': DATE_BOUND,
  'from public.attendance_attempts': [
    TENANT,
    'Asia/Kolkata',
    EMPLOYEES,
    FROM,
    TO,
  ],
  'from public.leave_request_days': DATE_BOUND,
  'from public.attendance_day_overrides': DATE_BOUND,
  'from public.attendance_corrections c': DATE_BOUND,
};

/** Normalized SQL predicate every statement must keep for its bound filters. */
const SQL_GUARDS: Record<string, string> = {
  attendance_today: 'select public.attendance_today($1)::text as today',
  'from public.tenants': 'from public.tenants where id = $1::uuid',
  'from public.attendance_settings': 'where tenant_id = $1::uuid',
  'from public.attendance_enrolments':
    'where tenant_id = $1::uuid and employee_id = any($2::uuid[]) and valid && $3::daterange',
  'from public.attendance_office_assignments':
    'where a.tenant_id = $1::uuid and a.employee_id = any($2::uuid[]) and a.valid && $3::daterange',
  'from public.attendance_weekly_off_overrides':
    'where tenant_id = $1::uuid and employee_id = any($2::uuid[]) and valid && $3::daterange',
  'from public.attendance_weekly_off_defaults':
    'where tenant_id = $1::uuid and valid && $2::daterange',
  'from public.holidays h':
    'from public.holidays h where h.tenant_id = $1::uuid and h.holiday_date between $2::date and $3::date',
  'from public.attendance_office_rules':
    'from public.attendance_office_rules where office_id = any($1::uuid[]) and valid && $2::daterange',
  'from public.attendance_records':
    'from public.attendance_records where tenant_id = $1::uuid and employee_id = any($2::uuid[]) and work_date between $3::date and $4::date',
  'from public.attendance_attempts':
    "where tenant_id = $1::uuid and employee_id = any($3::uuid[]) and outcome = 'mocked' and acknowledged_at is null and (attempted_at at time zone $2::text)::date between $4 and $5",
  'from public.leave_request_days':
    "where d.tenant_id = $1::uuid and d.employee_id = any($2::uuid[]) and d.leave_date between $3::date and $4::date and d.state in ('pending','approved')",
  'from public.attendance_day_overrides':
    'where tenant_id = $1::uuid and employee_id = any($2::uuid[]) and work_date between $3::date and $4::date and deleted_at is null',
  'from public.attendance_corrections c':
    'where c.tenant_id = $1::uuid and c.employee_id = any($2::uuid[]) and c.work_date between $3::date and $4::date',
};

const manualCheckin = new Date('2026-09-28T04:00:00.000Z');
const manualCheckout = new Date('2026-09-28T12:30:00.000Z');
const createdAt = '2026-09-28T13:00:00.000Z';
const setupAt = new Date('2026-01-01T00:00:00Z');

function scripted(): ScriptedRows {
  return {
    attendance_today: [{ today: TO }],
    'from public.tenants': [{ timezone: 'Asia/Kolkata' }],
    'from public.attendance_settings': [
      { enabled: true, setup_completed_at: setupAt },
    ],
    'from public.attendance_enrolments': EMPLOYEES.map((employee_id) => ({
      employee_id,
      valid: '[2026-01-01,)',
      enabled_at: setupAt,
    })),
    'from public.attendance_office_assignments': EMPLOYEES.map(
      (employee_id) => ({
        employee_id,
        valid: '[2026-01-01,)',
        office_id: OFFICE,
        office_name: 'Andheri West',
        office_lat: 19.1,
        office_lng: 72.8,
        radius_m: 100,
      }),
    ),
    'from public.attendance_weekly_off_overrides': [
      { employee_id: EMP_1, valid: '[2026-01-01,)', days: [3, 4] },
    ],
    'from public.attendance_weekly_off_defaults': [
      { valid: '[2026-01-01,)', days: [1, 2] },
    ],
    'from public.holidays h': [],
    'from public.attendance_office_rules': [
      {
        office_id: OFFICE,
        id: 'rule-1',
        valid: '[2026-01-01,)',
        start_time: '09:30:00',
        end_time: '18:30:00',
        late_cutoff_minutes: 15,
        full_day_hours: 8,
        half_day_hours: 4,
      },
    ],
    'from public.attendance_records': [
      {
        employee_id: EMP_2,
        work_date: TO,
        checkin_at: '2026-09-29T04:00:00.000Z',
        checkout_at: null,
        checkin_distance_m: 12,
        checkout_distance_m: null,
      },
    ],
    'from public.attendance_attempts': [
      { employee_id: EMP_1, attempt_date: FROM, n: '2' },
    ],
    'from public.leave_request_days': [
      {
        employee_id: EMP_1,
        leave_date: TO,
        state: 'approved',
        part: 'first_half',
        leave_request_id: 'leave-request-1',
      },
    ],
    'from public.attendance_day_overrides': [
      {
        employee_id: EMP_1,
        work_date: FROM,
        status: 'present',
        manual_checkin_at: manualCheckin,
        manual_checkout_at: manualCheckout,
      },
    ],
    'from public.attendance_corrections c': [
      {
        employee_id: EMP_1,
        work_date: FROM,
        created_at: createdAt,
        note: 'Corrected late punch',
        old_value: { checkin: '10:05' },
        new_value: { checkin: '10:00' },
        actor_name: 'Owner',
      },
    ],
  };
}

const key = (employeeId: string, workDate: string) =>
  `${employeeId}|${workDate}`;

describe('readDayStatusGrid — assembled rows', () => {
  it('reads every table once with tenant/employee/date bindings and SQL guards pinned', async () => {
    const { tx, calls } = fakeTx(scripted());

    const grid = await readDayStatusGrid(tx, TENANT, EMPLOYEES, FROM, TO);

    expect(grid.map((row) => key(row.employeeId, row.workDate))).toEqual([
      key(EMP_1, FROM),
      key(EMP_1, TO),
      key(EMP_2, FROM),
      key(EMP_2, TO),
    ]);
    expect(grid.every((row) => row.today === TO)).toBe(true);
    expect(calls).toHaveLength(TABLES.length);
    expect(calls.map((call) => call.table).sort()).toEqual([...TABLES].sort());
    for (const call of calls) {
      expect(call.params).toEqual(EXPECTED_PARAMS[call.table]);
      expect(call.sql.replace(/\s+/g, ' ')).toContain(SQL_GUARDS[call.table]);
    }
  });

  it('maps leave state/part/request id, attempts, override and latest correction per date', async () => {
    const { tx } = fakeTx(scripted());
    const grid = await readDayStatusGrid(tx, TENANT, EMPLOYEES, FROM, TO);
    const byKey = new Map(
      grid.map((row) => [key(row.employeeId, row.workDate), row]),
    );

    const correctedDay = byKey.get(key(EMP_1, FROM))!;
    expect(correctedDay.ctx.leaveRequestId).toBeNull();
    expect(correctedDay.ctx.leavePart).toBeNull();
    expect(correctedDay.ctx.officeId).toBe(OFFICE);
    expect(correctedDay.ctx.officeName).toBe('Andheri West');
    expect(correctedDay.hasUnackMockedAttempt).toBe(true);
    expect(correctedDay.override).toEqual({
      employee_id: EMP_1,
      work_date: FROM,
      status: 'present',
      manual_checkin_at: manualCheckin,
      manual_checkout_at: manualCheckout,
    });
    expect(correctedDay.record).toBeNull();
    expect(correctedDay.latestCorrection).toEqual({
      employee_id: EMP_1,
      work_date: FROM,
      created_at: createdAt,
      note: 'Corrected late punch',
      old_value: { checkin: '10:05' },
      new_value: { checkin: '10:00' },
      actor_name: 'Owner',
    });

    const leaveDay = byKey.get(key(EMP_1, TO))!;
    expect(leaveDay.ctx.leaveState).toBe('approved');
    expect(leaveDay.ctx.leavePart).toBe('first_half');
    expect(leaveDay.ctx.leaveRequestId).toBe('leave-request-1');
    expect(leaveDay.ctx.officeRulesId).toBe('rule-1');
    expect(leaveDay.ctx.startMinute).toBe(9 * 60 + 30);
    expect(leaveDay.ctx.endMinute).toBe(18 * 60 + 30);
    expect(leaveDay.ctx.midpointMinute).toBe(14 * 60);
    expect(leaveDay.hasUnackMockedAttempt).toBe(false);
    expect(leaveDay.override).toBeNull();
    expect(leaveDay.latestCorrection).toBeNull();
    expect(leaveDay.record).toBeNull();

    const recordDay = byKey.get(key(EMP_2, TO))!;
    expect(recordDay.override).toBeNull();
    expect(recordDay.latestCorrection).toBeNull();
    expect(recordDay.hasUnackMockedAttempt).toBe(false);
    expect(recordDay.ctx.leaveRequestId).toBeNull();
    expect(recordDay.ctx.tracked).toBe(true);
    expect(recordDay.record).toEqual({
      employee_id: EMP_2,
      work_date: TO,
      checkin_at: '2026-09-29T04:00:00.000Z',
      checkout_at: null,
      checkin_distance_m: 12,
      checkout_distance_m: null,
    });
  });

  it('selects the weekly-off override per employee, falling back to the tenant default', async () => {
    const { tx } = fakeTx(scripted());
    const grid = await readDayStatusGrid(tx, TENANT, EMPLOYEES, FROM, TO);
    const byKey = new Map(
      grid.map((row) => [key(row.employeeId, row.workDate), row]),
    );

    // Mon 28 + Tue 29: EMP_1's override [3,4] replaces the default [1,2].
    for (const workDate of [FROM, TO]) {
      const own = byKey.get(key(EMP_1, workDate))!;
      expect(own.ctx.isWeeklyOff).toBe(false);
      expect(own.ctx.isWorkingDay).toBe(true);
      const fallback = byKey.get(key(EMP_2, workDate))!;
      expect(fallback.ctx.isWeeklyOff).toBe(true);
      expect(fallback.ctx.isWorkingDay).toBe(false);
    }
  });
});
