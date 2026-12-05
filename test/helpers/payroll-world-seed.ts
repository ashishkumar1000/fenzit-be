import { randomUUID } from 'crypto';
import { monthEnd } from '../../src/payroll/run-window';
import type { PayrollWorld, WorldEmployee } from './payroll-world';
import { must } from './payroll-world';

/**
 * The money inputs of a payroll world (28-18): Basic + HRA components, one
 * salary structure per employee (HRA = 40% of Basic), and a full month of
 * attendance — office, enrolment, Sunday weekly-off, a punch on every other
 * day — so a run of the salary month pays the full structure.
 */
export async function seedStructure(
  w: PayrollWorld,
  employees: WorldEmployee[],
): Promise<{ basic: string; hra: string }> {
  const create = async (payload: Record<string, unknown>) => {
    const res = await w.app.inject({
      method: 'POST',
      url: '/api/v1/payroll/components',
      headers: w.ownerHeaders(),
      payload,
    });
    if (res.statusCode !== 201) {
      throw new Error(`component failed: ${res.statusCode} ${res.body}`);
    }
    return (JSON.parse(res.body) as { id: string }).id;
  };
  const basic = await create({ name: 'Basic', isBasic: true });
  const hra = await create({ name: 'HRA' });
  for (const e of employees) {
    const res = await w.app.inject({
      method: 'PUT',
      url: `/api/v1/members/${w.employees[e.key]}/salary-structures`,
      headers: w.ownerHeaders(),
      payload: {
        effectiveFrom: e.joinDate ?? `${w.month}-01`,
        lines: [
          { componentId: basic, amount: e.basic },
          {
            componentId: hra,
            formula: {
              kind: 'percent-of',
              percent: 40,
              of: { kind: 'component', componentId: basic },
            },
          },
        ],
      },
    });
    if (res.statusCode !== 200) {
      throw new Error(`structure failed: ${res.statusCode} ${res.body}`);
    }
  }
  return { basic, hra };
}

/** Every day of the month except Sundays (the weekly off). */
export function workingDays(month: string): string[] {
  const out: string[] = [];
  const last = Number(monthEnd(month).slice(8, 10));
  for (let d = 1; d <= last; d++) {
    const date = `${month}-${String(d).padStart(2, '0')}`;
    if (new Date(`${date}T00:00:00Z`).getUTCDay() !== 0) out.push(date);
  }
  return out;
}

export async function seedAttendanceWorld(
  w: PayrollWorld,
  employees: WorldEmployee[],
): Promise<void> {
  const { admin, pool, tenant, month } = w;
  must(
    await admin.from('attendance_settings').upsert(
      {
        tenant_id: tenant,
        enabled: true,
        setup_completed_at: new Date().toISOString(),
      },
      { onConflict: 'tenant_id' },
    ),
  );
  const office = must(
    await admin
      .from('attendance_offices')
      .insert({
        tenant_id: tenant,
        name: 'World Office',
        latitude: 12.9716,
        longitude: 77.5946,
        radius_m: 200,
      })
      .select('id')
      .single<{ id: string }>(),
  );
  const valid = `[${month}-01,${monthEnd(month).slice(0, 4)}-12-31)`;
  must(
    await admin.from('attendance_weekly_off_defaults').insert({
      tenant_id: tenant,
      valid: valid as never,
      days: [7],
    }),
  );
  const days = [
    ...workingDays(month),
    ...(w.second ? workingDays(w.second) : []),
  ];
  for (const e of employees) {
    const employeeId = w.employees[e.key];
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query(
        `insert into public.attendance_enrolments (tenant_id, employee_id, valid, enabled_at)
         values ($1::uuid, $2::uuid, $3::daterange, $4::timestamptz)`,
        [tenant, employeeId, valid, `${month}-01T00:00:00+05:30`],
      );
      await client.query(
        `insert into public.attendance_office_assignments (tenant_id, employee_id, office_id, valid)
         values ($1::uuid, $2::uuid, $3::uuid, $4::daterange)`,
        [tenant, employeeId, office.id, valid],
      );
      await client.query('commit');
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    await punchDays(w, employeeId, office.id, days);
  }
}

/** One full-day record per date, in bulk (attempt rows first: the FK). */
async function punchDays(
  w: PayrollWorld,
  employeeId: string,
  officeId: string,
  dates: string[],
): Promise<void> {
  const inIds = dates.map(() => randomUUID());
  const outIds = dates.map(() => randomUUID());
  const attempt = (kind: string, time: string, ids: string[]) =>
    w.pool.query(
      `insert into public.attendance_attempts
         (id, tenant_id, employee_id, request_id, kind, outcome, latitude, longitude,
          accuracy_m, distance_m, radius_m, mocked, attempted_at)
       select t.id, $1::uuid, $2::uuid, gen_random_uuid(), $3, 'ok', 12.9716, 77.5946,
              8, 12, 200, false, (t.d::text || $4)::timestamptz
         from unnest($5::uuid[], $6::date[]) as t(id, d)`,
      [w.tenant, employeeId, kind, time, ids, dates],
    );
  await attempt('check_in', 'T09:30:00+05:30', inIds);
  await attempt('check_out', 'T18:30:00+05:30', outIds);
  await w.pool.query(
    `insert into public.attendance_records
       (tenant_id, employee_id, work_date, office_id, radius_m,
        checkin_at, checkin_attempt_id, checkin_lat, checkin_lng, checkin_accuracy_m,
        checkin_distance_m, checkin_mocked,
        checkout_at, checkout_attempt_id, checkout_lat, checkout_lng, checkout_accuracy_m,
        checkout_distance_m, checkout_mocked)
     select $1::uuid, $2::uuid, t.d, $3::uuid, 200,
            (t.d::text || 'T09:30:00+05:30')::timestamptz, t.i, 12.9716, 77.5946, 8, 12, false,
            (t.d::text || 'T18:30:00+05:30')::timestamptz, t.o, 12.9716, 77.5946, 8, 14, false
       from unnest($4::date[], $5::uuid[], $6::uuid[]) as t(d, i, o)`,
    [w.tenant, employeeId, officeId, dates, inIds, outIds],
  );
}
