import { ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { JwtService } from '@nestjs/jwt';
import { Pool } from 'pg';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { randomUUID } from 'crypto';
import { AppModule } from '../../src/app.module';
import { VALIDATION_PIPE_OPTIONS } from '../../src/common/validation-pipe-options';
import { nextMonth, prevMonth } from '../../src/payroll/run-window';
import { accessToken } from './auth-test-utils';
import { purgeCompanyChildren } from './attendance-company-fixture';
import { deleteAuditRows } from './rls-seed';
import { seedAttendanceWorld, seedStructure } from './payroll-world-seed';

/**
 * A throwaway payroll company for the extra-payments journeys (28-18): one
 * tenant (A) with an owner and N employees, a second tenant (B) with its own
 * owner, the salary components, structures and a full month of attendance.
 * Every month is computed from the database clock (never hard-coded), so the
 * suites do not rot when the calendar moves. Real credentials only.
 */
const DATABASE_URL = process.env['DATABASE_URL'] ?? '';
const SUPABASE_URL = process.env['SUPABASE_URL'] ?? '';
const SERVICE_KEY =
  process.env['SUPABASE_SERVICE_ROLE_KEY'] ??
  process.env['SUPABASE_SERVICE_KEY'] ??
  '';
export const IS_REAL_DB =
  DATABASE_URL.includes('@') &&
  SUPABASE_URL.startsWith('https://') &&
  !SUPABASE_URL.startsWith('https://test.supabase.co') &&
  SERVICE_KEY !== '';

/** Names of every row this helper creates start with this: the leftover sweep. */
export const WORLD_PREFIX = 'xp8 world';

export interface WorldEmployee {
  key: string;
  /** Monthly Basic, rupees as text ("20000.00"); HRA is 40% of it. */
  basic: string;
  /** Join date; defaults to the first day of the salary month. */
  joinDate?: string;
}

export interface PayrollWorld {
  app: NestFastifyApplication;
  pool: Pool;
  admin: SupabaseClient<any, any, 'public', any, any>;
  jwt: JwtService;
  tenant: string;
  otherTenant: string;
  owner: string;
  otherOwner: string;
  /** The first salary month (one month before today by default). */
  month: string;
  /** The month after `month`, when the world was booted with 2 months. */
  second: string | null;
  /** user ids by the key given in `employees` */
  employees: Record<string, string>;
  components: { basic: string; hra: string };
  headers(userId: string): Record<string, string>;
  ownerHeaders(): Record<string, string>;
  crew: string[];
  /** Removes both tenants, their users and every row under them. */
  close(): Promise<void>;
}

/** Unwrap a MUST-succeed supabase call. */
export function must<T>(res: {
  data: T | null;
  error: { message: string } | null;
}): T {
  if (res.error) throw new Error(`fixture failed: ${res.error.message}`);
  return res.data as T;
}

export async function bootWorld(
  employees: WorldEmployee[],
  opts: { months?: number } = {},
): Promise<PayrollWorld> {
  const pool = new Pool({
    connectionString: DATABASE_URL,
    ssl: { rejectUnauthorized: false },
    max: 3,
  });
  const admin = createClient(SUPABASE_URL, SERVICE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  await sweepLeftovers(pool, admin);
  const moduleFixture = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();
  const app = moduleFixture.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter(),
  );
  app.setGlobalPrefix('api/v1');
  app.useGlobalPipes(new ValidationPipe(VALIDATION_PIPE_OPTIONS));
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  const jwt = moduleFixture.get(JwtService);

  const tenant = randomUUID();
  const otherTenant = randomUUID();
  const owner = randomUUID();
  const otherOwner = randomUUID();
  const ids = Object.fromEntries(employees.map((e) => [e.key, randomUUID()]));
  const crew = [owner, otherOwner, ...Object.values(ids)];
  const stamp = Date.now();
  must(
    await admin.from('users').insert(
      crew.map((id, i) => ({
        id,
        country_code: '+91',
        phone_number: `7${stamp}${i}`.slice(-12).replace(/[^0-9]/g, ''),
        name: `${WORLD_PREFIX} ${i}`,
      })),
    ),
  );
  must(
    await admin.from('tenants').insert([
      {
        id: tenant,
        created_by: owner,
        company_name: `${WORLD_PREFIX} ${tenant.slice(0, 8)}`,
        state_code: 'KA',
        timezone: 'Asia/Kolkata',
      },
      {
        id: otherTenant,
        created_by: otherOwner,
        company_name: `${WORLD_PREFIX} stranger ${otherTenant.slice(0, 8)}`,
        state_code: 'KA',
        timezone: 'Asia/Kolkata',
      },
    ]),
  );
  const today = (
    await pool.query<{ d: string }>(
      `select (now() at time zone 'Asia/Kolkata')::date::text as d`,
    )
  ).rows[0].d;
  // `months` ended salary months to work with; `month` is the first of them
  // (the company's first salary month), `second` the one after it.
  const monthsBack = Math.max(opts.months ?? 1, 1);
  let month = today.slice(0, 7);
  for (let i = 0; i < monthsBack; i++) month = prevMonth(month);
  const second = monthsBack > 1 ? nextMonth(month) : null;
  must(
    await admin.from('memberships').insert([
      { ...member(owner, tenant, 'company_admin', 'EMP-900'), is_owner: true },
      {
        ...member(otherOwner, otherTenant, 'company_admin', 'EMP-900'),
        is_owner: true,
      },
      ...employees.map((e, i) => ({
        ...member(ids[e.key], tenant, 'employee', `EMP-${100 + i}`),
        join_date: e.joinDate ?? `${month}-01`,
      })),
    ]),
  );
  const bearer = (id: string) => ({
    authorization: `Bearer ${accessToken(jwt, id)}`,
  });
  const world: PayrollWorld = {
    app,
    pool,
    admin,
    jwt,
    tenant,
    otherTenant,
    owner,
    otherOwner,
    month,
    second,
    employees: ids,
    components: { basic: '', hra: '' },
    headers: bearer,
    ownerHeaders: () => bearer(owner),
    crew,
    close: async () => {
      await app.close();
      await removeRows(pool, admin, [tenant, otherTenant], crew);
      await pool.end();
    },
  };
  must(
    await admin
      .from('payroll_settings')
      .upsert({ tenant_id: tenant, first_salary_month: month }),
  );
  // PF covers the company from the salary month; every employee carries both
  // PF numbers (the deduction gate) and a PAN.
  const pf = await app.inject({
    method: 'PUT',
    url: '/api/v1/payroll/pf-config',
    headers: world.ownerHeaders(),
    payload: { effectiveFrom: `${month}-01`, covered: true },
  });
  if (pf.statusCode !== 200) throw new Error(`pf-config: ${pf.body}`);
  for (const [i, e] of employees.entries()) {
    must(
      await admin
        .from('memberships')
        .update({
          pan: `ABCPE${1000 + i}F`,
          uan_number: `1012345${String(600 + i).padStart(5, '0')}`,
          pf_account_number: `PF/W/${1000 + i}`,
        })
        .eq('user_id', ids[e.key])
        .eq('tenant_id', tenant),
    );
  }
  world.components = await seedStructure(world, employees);
  await seedAttendanceWorld(world, employees);
  return world;
}

function member(userId: string, tenantId: string, role: string, code: string) {
  return {
    is_owner: false,
    user_id: userId,
    tenant_id: tenantId,
    role,
    status: 'active',
    employee_code: code,
  };
}

async function removeRows(
  pool: Pool,
  admin: SupabaseClient<any, any, 'public', any, any>,
  tenants: string[],
  users: string[],
): Promise<void> {
  await deleteAuditRows(tenants, users);
  await purgeCompanyChildren(pool, tenants);
  const t = await admin.from('tenants').delete().in('id', tenants);
  if (t.error) throw new Error(`tenants leak: ${t.error.message}`);
  const u = await admin.from('users').delete().in('id', users);
  if (u.error) throw new Error(`users leak: ${u.error.message}`);
}

/** A crashed earlier run leaves rows: remove every world by its name prefix. */
async function sweepLeftovers(
  pool: Pool,
  admin: SupabaseClient<any, any, 'public', any, any>,
): Promise<void> {
  const old = await pool.query<{ id: string }>(
    `select id from public.tenants where company_name like $1`,
    [`${WORLD_PREFIX}%`],
  );
  if (old.rows.length === 0) return;
  const users = await pool.query<{ id: string }>(
    `select id from public.users where name like $1`,
    [`${WORLD_PREFIX}%`],
  );
  await removeRows(
    pool,
    admin,
    old.rows.map((r) => r.id),
    users.rows.map((r) => r.id),
  );
}
