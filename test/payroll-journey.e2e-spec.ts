import { ValidationPipe } from '@nestjs/common';
import { VALIDATION_PIPE_OPTIONS } from '../src/common/validation-pipe-options';
import { Test, TestingModule } from '@nestjs/testing';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { JwtService } from '@nestjs/jwt';
import { AppModule } from '../src/app.module';
import { Pool } from 'pg';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { accessToken } from './helpers/auth-test-utils';
import { purgeCompanyChildren } from './helpers/attendance-company-fixture';
import { deleteAuditRows } from './helpers/rls-seed';
import { monthsEmployedInFy, tdsProjection } from '../src/payroll/run-math';
import { accruedMonthly, fyOf } from '../src/attendance/leave-balance.math';

/**
 * The payroll module's real-DB JOURNEY suite, opened by story 23-1 (CAP-13,
 * employment data for payroll). The standing rule holds: each step is ONE real
 * API call + the database as referee. Later payroll stories append their legs
 * here in epic order.
 *
 * The tenant is seeded from canonical-fixture.md — Employee A's Form V fields
 * verbatim (code EMP-001, Field Technician, Field Operations, DOB 1995-04-12,
 * father Ramesh Sharma, PAN ABCPE1234F, UAN 101234567890, PF PY/ABC/12345/000,
 * bank account 1234567890, IFSC HDFC0001234, HDFC Bank, joined 2026-09-01).
 * The fixture's money rows arrive with the salary-structure stories.
 *
 * Requires real credentials (DATABASE_URL / SUPABASE_URL + service key, NOT
 * the jest.env.setup.ts dummies) — skipped otherwise. Throwaway tenants per
 * run, removed in cleanup() in FK-safe order.
 */

const DATABASE_URL = process.env['DATABASE_URL'] ?? '';
const SUPABASE_URL = process.env['SUPABASE_URL'] ?? '';
const SUPABASE_SERVICE_KEY =
  process.env['SUPABASE_SERVICE_ROLE_KEY'] ??
  process.env['SUPABASE_SERVICE_KEY'] ??
  '';
const IS_REAL_DB =
  DATABASE_URL.includes('@') &&
  SUPABASE_URL.startsWith('https://') &&
  !SUPABASE_URL.startsWith('https://test.supabase.co') &&
  SUPABASE_SERVICE_KEY !== '';

// The 23-8 PDF legs run the REAL upload pipeline (pdfmake → R2 → presigned
// URL), so they need real CLOUDFLARE_R2_* credentials — jest.env.setup.ts
// falls back to stubs when unset, and stubs die at the R2 edge (TLS), not at
// boot. Real creds are detected by the stub values' absence: any value the
// setup itself would have injected means the env never carried real ones.
const IS_REAL_R2 =
  !!process.env['CLOUDFLARE_R2_ACCOUNT_ID'] &&
  process.env['CLOUDFLARE_R2_ACCOUNT_ID'] !== 'test-account-id' &&
  !!process.env['CLOUDFLARE_R2_BUCKET'] &&
  process.env['CLOUDFLARE_R2_BUCKET'] !== 'test-bucket';

jest.setTimeout(120_000);

const TZ = 'Asia/Kolkata';

/** Employee A (canonical fixture), verbatim — the payload the full save PATCHes. */
const EMPLOYEE_A_FORM_V = {
  employeeCode: 'EMP-001',
  joinDate: '2026-09-01',
  pan: 'ABCPE1234F',
  dateOfBirth: '1995-04-12',
  fatherName: 'Ramesh Sharma',
  pfAccountNumber: 'PY/ABC/12345/000',
  uanNumber: '101234567890',
  designation: 'Field Technician',
  department: 'Field Operations',
  bankAccountNumber: '1234567890',
  ifscCode: 'HDFC0001234',
  bankName: 'HDFC Bank',
};

/** Employee A as the memberships row must hold it after the full save. */
const EMPLOYEE_A_ROW = {
  employee_code: 'EMP-001',
  join_date: '2026-09-01',
  exit_date: null,
  pan: 'ABCPE1234F',
  date_of_birth: '1995-04-12',
  father_name: 'Ramesh Sharma',
  mother_name: null,
  spouse_name: null,
  pf_account_number: 'PY/ABC/12345/000',
  uan_number: '101234567890',
  designation: 'Field Technician',
  department: 'Field Operations',
  bank_account_number: '1234567890',
  ifsc_code: 'HDFC0001234',
  bank_name: 'HDFC Bank',
};

/** Unwrap a MUST-succeed supabase call. */
function must<T>(res: {
  data: T | null;
  error: { message: string } | null;
}): T {
  if (res.error) throw new Error(`fixture failed: ${res.error.message}`);
  return res.data as T;
}

describe('Payroll journey (real DB, real routes)', () => {
  const maybeIt = IS_REAL_DB ? it : it.skip;
  // The PDF legs (real upload pipeline) additionally need real R2 creds —
  // with stubs they would run and die mid-run at the R2 edge, which the
  // plan forbids ("never a silent green" — this is a LOUD skip marker).
  const pdfMaybeIt = IS_REAL_R2 ? maybeIt : it.skip;
  if (!IS_REAL_R2) {
    console.warn(
      '23-8 PDF legs SKIPPED — real CLOUDFLARE_R2_* credentials are required for the real upload pipeline',
    );
  }
  let app: NestFastifyApplication;
  let jwt: JwtService;
  let pool: Pool;
  let admin: SupabaseClient<any, any, 'public', any, any>;

  const tenant = randomUUID();
  const otherTenant = randomUUID();
  const owner = randomUUID();
  const employeeA = randomUUID();
  const memberC = randomUUID(); // removed by a leg; its exit is owner-fixable
  const memberD = randomUUID(); // remove audit predates the join — the clamp
  const memberE = randomUUID(); // remove audit after the join — the clean case
  const otherOwner = randomUUID();
  const platformAdmin = randomUUID(); // staff, no membership anywhere
  // The 23-6 fixture variants: B (join Oct 20), C2 (exit Oct 10),
  // E (join Oct 2), I (join Oct 3), the no-PAN/checkout-missing employee,
  // and the never-enrolled skip.
  const empB = randomUUID();
  const empC2 = randomUUID();
  const empE = randomUUID();
  const empI = randomUUID();
  const empNoPan = randomUUID();
  const empSkip = randomUUID();

  const crew = [
    owner,
    employeeA,
    memberC,
    memberD,
    memberE,
    otherOwner,
    platformAdmin,
    empB,
    empC2,
    empE,
    empI,
    empNoPan,
    empSkip,
  ];
  const phones = Array.from({ length: crew.length }, (_, i) =>
    `7${Date.now()}${i}`.slice(-12).replace(/[^0-9]/g, ''),
  );

  const bearerFor = (userId: string): string => accessToken(jwt, userId);
  const employmentUrl = (userId: string) =>
    `/api/v1/members/${userId}/employment`;
  // The bearer is minted per call: the JwtService only exists after beforeAll.
  const ownerHeaders = () => ({ authorization: `Bearer ${bearerFor(owner)}` });

  /** The employment columns of one membership row, straight from the DB. */
  async function employmentRowOf(
    userId: string,
    tenantId = tenant,
  ): Promise<Record<string, unknown>> {
    const { rows } = await pool.query<Record<string, unknown>>(
      `select employee_code, join_date::text as join_date, exit_date::text as exit_date,
              pan, date_of_birth::text as date_of_birth,
              father_name, mother_name, spouse_name,
              pf_account_number, uan_number, designation, department,
              bank_account_number, ifsc_code, bank_name
         from public.memberships
        where tenant_id = $1 and user_id = $2`,
      [tenantId, userId],
    );
    const row = rows[0];
    if (!row) {
      throw new Error(
        `employment row missing for user ${userId} in tenant ${tenantId}`,
      );
    }
    return row;
  }

  async function auditEmploymentCount(targetUserId: string): Promise<number> {
    const { rows } = await pool.query<{ n: number }>(
      `select count(*)::int as n from public.audit_log
        where tenant_id = $1 and action = 'member.employment_update'
          and target_user_id = $2`,
      [tenant, targetUserId],
    );
    return rows[0].n;
  }

  beforeAll(async () => {
    if (!IS_REAL_DB) return;
    pool = new Pool({
      connectionString: DATABASE_URL,
      ssl: { rejectUnauthorized: false },
      max: 2,
    });
    admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(new ValidationPipe(VALIDATION_PIPE_OPTIONS));
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    jwt = moduleFixture.get(JwtService);

    must(
      await admin.from('users').insert(
        crew.map((id, i) => ({
          id,
          country_code: '+91',
          phone_number: phones[i],
          name: `payroll journey ${i}`,
          platform_admin: id === platformAdmin,
        })),
      ),
    );
    must(
      await admin.from('tenants').insert([
        {
          id: tenant,
          created_by: owner,
          company_name: `payroll journey ${tenant.slice(0, 8)}`,
          state_code: 'KA',
          timezone: TZ,
        },
        {
          id: otherTenant,
          created_by: otherOwner,
          company_name: `payroll stranger ${otherTenant.slice(0, 8)}`,
          state_code: 'KA',
          timezone: TZ,
        },
      ]),
    );
    // The FIXED leave catalog (23-13): the journey's tenant is created
    // directly, so it seeds what company setup now seeds for real ones —
    // the migration only ensured the catalog for tenants that predate it.
    must(
      (await admin.from('leave_types').upsert(
        [
          {
            name: 'Earned Leave',
            code: 'earned',
            accrual_mode: 'monthly',
            accrual_days: 1,
            carry_forward: true,
          },
          {
            name: 'Sick Leave',
            code: 'sick',
            accrual_mode: 'monthly',
            accrual_days: 0.5,
            carry_forward: false,
          },
          {
            name: 'Bereavement',
            code: 'bereavement',
            accrual_mode: 'annual',
            accrual_days: 0,
            carry_forward: false,
          },
          {
            name: 'Comp-Off',
            code: 'comp_off',
            accrual_mode: 'none',
            accrual_days: 0,
            carry_forward: false,
          },
        ].map((t) => ({
          tenant_id: tenant,
          ...t,
          paid: true,
          enabled: true,
        })),
        { onConflict: 'tenant_id,code', ignoreDuplicates: true },
      )) as { data: null; error: { message: string } | null },
    );
    // Codes are explicit so Employee A carries the fixture's EMP-001; the
    // insert trigger keeps a caller-supplied code untouched.
    must(
      await admin.from('memberships').insert([
        {
          user_id: employeeA,
          tenant_id: tenant,
          role: 'employee',
          status: 'active',
          employee_code: 'EMP-001',
        },
        {
          user_id: owner,
          tenant_id: tenant,
          role: 'company_admin',
          status: 'active',
          employee_code: 'EMP-002',
        },
        {
          user_id: memberC,
          tenant_id: tenant,
          role: 'employee',
          status: 'active',
          employee_code: 'EMP-003',
        },
        {
          user_id: otherOwner,
          tenant_id: otherTenant,
          role: 'company_admin',
          status: 'active',
          employee_code: 'EMP-001',
        },
      ]),
    );
  });

  afterAll(async () => {
    if (!IS_REAL_DB) return;
    await app.close();
    // The audit rows go first (append-only, so with the trigger off for one
    // transaction — rls-seed's idiom): they RESTRICT both tenants and users.
    await deleteAuditRows([tenant, otherTenant], crew);
    await purgeCompanyChildren(pool, [tenant, otherTenant]);
    const tenants = await admin
      .from('tenants')
      .delete()
      .in('id', [tenant, otherTenant]);
    if (tenants.error) {
      throw new Error(`tenants leak: ${tenants.error.message}`);
    }
    const del = await admin.from('users').delete().in('id', crew);
    if (del.error) throw new Error(`users leak: ${del.error.message}`);
    await pool.end();
  });

  maybeIt(
    '23-1 — the full Form V save persists every column, round-trips, and audits exactly once',
    async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: employmentUrl(employeeA),
        headers: ownerHeaders(),
        payload: EMPLOYEE_A_FORM_V,
      });
      expect(res.statusCode).toBe(200);

      // GET round-trips every field the fixture names.
      const read = await app.inject({
        method: 'GET',
        url: employmentUrl(employeeA),
        headers: ownerHeaders(),
      });
      expect(read.statusCode).toBe(200);
      expect(JSON.parse(read.body)).toMatchObject(EMPLOYEE_A_FORM_V);

      // The DB referee reads every column — mother/spouse never seeded, stay null.
      expect(await employmentRowOf(employeeA)).toMatchObject(EMPLOYEE_A_ROW);

      // One change, exactly one audit row — and an identical repeat save adds none.
      expect(await auditEmploymentCount(employeeA)).toBe(1);
      const repeat = await app.inject({
        method: 'PATCH',
        url: employmentUrl(employeeA),
        headers: ownerHeaders(),
        payload: EMPLOYEE_A_FORM_V,
      });
      expect(repeat.statusCode).toBe(200);
      expect(await auditEmploymentCount(employeeA)).toBe(1);
    },
  );

  maybeIt(
    '23-1 — an exit before the join is refused in plain English',
    async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: employmentUrl(employeeA),
        headers: ownerHeaders(),
        payload: { exitDate: '2026-08-31' },
      });
      expect(res.statusCode).toBe(422);
      expect(res.body).toContain('before');
      expect(await employmentRowOf(employeeA)).toMatchObject(EMPLOYEE_A_ROW);
    },
  );

  maybeIt(
    '23-1 — a malformed PAN and a malformed IFSC are refused',
    async () => {
      const pan = await app.inject({
        method: 'PATCH',
        url: employmentUrl(employeeA),
        headers: ownerHeaders(),
        payload: { pan: '12bcd345g' },
      });
      expect(pan.statusCode).toBe(422);
      expect(pan.body).toContain('pan');

      const ifsc = await app.inject({
        method: 'PATCH',
        url: employmentUrl(employeeA),
        headers: ownerHeaders(),
        payload: { ifscCode: 'HDFC12XY34' },
      });
      expect(ifsc.statusCode).toBe(422);
      expect(ifsc.body).toContain('ifscCode');
    },
  );

  maybeIt(
    '23-1 — another company admin gets 404 for our member, never the record',
    async () => {
      const res = await app.inject({
        method: 'GET',
        url: employmentUrl(employeeA),
        headers: { authorization: `Bearer ${bearerFor(otherOwner)}` },
      });
      expect(res.statusCode).toBe(404);
      expect((JSON.parse(res.body) as { error_code: string }).error_code).toBe(
        'RESOURCE_NOT_FOUND',
      );
    },
  );

  maybeIt(
    '23-1 — clearing the join date is allowed: the run skip path stays real',
    async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: employmentUrl(employeeA),
        headers: ownerHeaders(),
        payload: { joinDate: null },
      });
      expect(res.statusCode).toBe(200);
      expect((await employmentRowOf(employeeA))['join_date']).toBeNull();
    },
  );

  maybeIt(
    '23-1 — an exit without a join is refused, also when the join is cleared in the same request',
    async () => {
      // The join is null after the previous leg: an exit alone has nothing to end.
      const alone = await app.inject({
        method: 'PATCH',
        url: employmentUrl(employeeA),
        headers: ownerHeaders(),
        payload: { exitDate: '2026-10-10' },
      });
      expect(alone.statusCode).toBe(422);
      expect(alone.body).toContain('joining date');

      // Judged on the state AFTER the save: clearing the join while setting the
      // exit in one PATCH is the same refusal, not a loophole.
      const sameRequest = await app.inject({
        method: 'PATCH',
        url: employmentUrl(employeeA),
        headers: ownerHeaders(),
        payload: { joinDate: null, exitDate: '2026-10-10' },
      });
      expect(sameRequest.statusCode).toBe(422);
      expect((await employmentRowOf(employeeA))['exit_date']).toBeNull();

      // Restore the fixture state for the legs below.
      const restore = await app.inject({
        method: 'PATCH',
        url: employmentUrl(employeeA),
        headers: ownerHeaders(),
        payload: { joinDate: EMPLOYEE_A_FORM_V.joinDate },
      });
      expect(restore.statusCode).toBe(200);
    },
  );

  maybeIt(
    '23-1 — the employee code is permanent: clearing it is refused',
    async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: employmentUrl(employeeA),
        headers: ownerHeaders(),
        payload: { employeeCode: null },
      });
      expect(res.statusCode).toBe(422);
      expect(res.body).toContain('permanent');
      expect((await employmentRowOf(employeeA))['employee_code']).toBe(
        'EMP-001',
      );
    },
  );

  maybeIt(
    '23-1 — an invented calendar date is refused (a real parse, not a regex)',
    async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: employmentUrl(employeeA),
        headers: ownerHeaders(),
        payload: { joinDate: '2026-02-30' },
      });
      expect(res.statusCode).toBe(422);
      expect(res.body).toContain('joinDate');
    },
  );

  maybeIt(
    '23-1 — an employee code another member already wears is a 409 naming it',
    async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: employmentUrl(employeeA),
        headers: ownerHeaders(),
        payload: { employeeCode: 'EMP-003' },
      });
      expect(res.statusCode).toBe(409);
      expect((JSON.parse(res.body) as { error_code: string }).error_code).toBe(
        'DUPLICATE_RESOURCE',
      );
      expect(res.body).toContain('EMP-003');
      expect((await employmentRowOf(employeeA))['employee_code']).toBe(
        'EMP-001',
      );
    },
  );

  maybeIt(
    "23-1 — the migration file's own backfill clamps, never inverts (replayed verbatim, rolled back)",
    async () => {
      // Two removed members in the world the backfill expects (rows start
      // exit-NULL, like every membership before the migration ran): D's
      // remove audit predates its join (unclampable — must stay NULL, never
      // inverted); E's follows it (must land).
      must(
        await admin.from('memberships').insert([
          {
            user_id: memberD,
            tenant_id: tenant,
            role: 'employee',
            status: 'removed',
            employee_code: 'EMP-004',
            created_at: '2026-09-01T04:30:00Z', // 09:30 IST on 2026-09-01
          },
          {
            user_id: memberE,
            tenant_id: tenant,
            role: 'employee',
            status: 'removed',
            employee_code: 'EMP-005',
            created_at: '2026-09-01T04:30:00Z',
          },
        ]),
      );
      must(
        await admin.from('audit_log').insert([
          {
            actor_user_id: owner,
            actor_is_platform_admin: false,
            tenant_id: tenant,
            action: 'member.remove',
            target_user_id: memberD,
            created_at: '2026-08-25T04:30:00Z', // BEFORE the join — the clamp case
            details: {},
          },
          {
            actor_user_id: owner,
            actor_is_platform_admin: false,
            tenant_id: tenant,
            action: 'member.remove',
            target_user_id: memberE,
            created_at: '2026-09-10T04:30:00Z', // after the join — the clean case
            details: {},
          },
        ]),
      );

      // The migration FILE is the oracle, not a hand copy: pull its two
      // backfill UPDATEs out verbatim, so editing the backfill breaks this
      // leg. They run UNSCOPED inside a transaction that always rolls back,
      // so the shared database is untouched; the leg runs before any other
      // leg sets an API exit, which is exactly the all-exit-NULL world the
      // migration itself ran in (a replay among API-set exits would trip the
      // exit >= join CHECK on those rows).
      const migrationSql = readFileSync(
        resolve(
          __dirname,
          '../supabase/migrations/20261117100000_membership_employment_data.sql',
        ),
        'utf8',
      );
      const backfillUpdates = migrationSql
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('--'))
        .join('\n')
        .split(';')
        .filter((chunk) => /update public\.memberships/.test(chunk));
      expect(backfillUpdates).toHaveLength(2);

      const client = await pool.connect();
      try {
        await client.query('begin');
        for (const statement of backfillUpdates) {
          await client.query(statement);
        }
        const clamped = await client.query<{
          join_date: string | null;
          exit_date: string | null;
        }>(
          `select join_date::text as join_date, exit_date::text as exit_date
             from public.memberships
            where tenant_id = $1 and user_id = $2`,
          [tenant, memberD],
        );
        expect(clamped.rows[0]).toMatchObject({
          join_date: '2026-09-01',
          exit_date: null, // dropped — never stored inverted
        });
        const clean = await client.query<{
          join_date: string | null;
          exit_date: string | null;
        }>(
          `select join_date::text as join_date, exit_date::text as exit_date
             from public.memberships
            where tenant_id = $1 and user_id = $2`,
          [tenant, memberE],
        );
        expect(clean.rows[0]).toMatchObject({
          join_date: '2026-09-01',
          exit_date: '2026-09-10',
        });
        await client.query('rollback');
      } catch (e) {
        await client.query('rollback').catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
    },
  );

  maybeIt(
    '23-1 — a removed membership stays editable: the owner fixes its exit date',
    async () => {
      // The remove flow's DB facts: status flip + the member.remove audit row.
      must(
        await admin
          .from('memberships')
          .update({ status: 'removed' })
          .eq('user_id', memberC)
          .eq('tenant_id', tenant),
      );
      must(
        await admin.from('audit_log').insert({
          actor_user_id: owner,
          actor_is_platform_admin: false,
          tenant_id: tenant,
          action: 'member.remove',
          target_user_id: memberC,
          details: { old_role: 'employee', old_status: 'active' },
        }),
      );

      // C joined backfill-free (suite rows carry no join), so the fix is one
      // save of both dates: the window 2026-09-01 → 2026-10-10.
      const res = await app.inject({
        method: 'PATCH',
        url: employmentUrl(memberC),
        headers: ownerHeaders(),
        payload: { joinDate: '2026-09-01', exitDate: '2026-10-10' },
      });
      expect(res.statusCode).toBe(200);
      const row = await employmentRowOf(memberC);
      expect(row['join_date']).toBe('2026-09-01');
      expect(row['exit_date']).toBe('2026-10-10');
    },
  );

  maybeIt(
    '23-1 — an employee token is forbidden on the employment record',
    async () => {
      const employeeHeaders = {
        authorization: `Bearer ${bearerFor(employeeA)}`,
      };
      const read = await app.inject({
        method: 'GET',
        url: employmentUrl(employeeA),
        headers: employeeHeaders,
      });
      expect(read.statusCode).toBe(403);

      const write = await app.inject({
        method: 'PATCH',
        url: employmentUrl(employeeA),
        headers: employeeHeaders,
        payload: { designation: 'Senior Technician' },
      });
      expect(write.statusCode).toBe(403);
      expect((await employmentRowOf(employeeA))['designation']).toBe(
        'Field Technician',
      );
    },
  );

  maybeIt(
    '23-1 — the new fields never reach the member list or /me',
    async () => {
      // Key-aware, not substring: "company_admin" contains "pan", and a raw
      // body grep would cry wolf. Every key of every nested object is checked.
      const BANNED_KEYS = [
        'pan',
        'joinDate',
        'exitDate',
        'dateOfBirth',
        'fatherName',
        'motherName',
        'spouseName',
        'pfAccountNumber',
        'uanNumber',
        'designation',
        'department',
        'bankAccountNumber',
        'ifscCode',
        'bankName',
      ];
      const keysOf = (
        value: unknown,
        seen = new Set<string>(),
      ): Set<string> => {
        if (Array.isArray(value)) {
          for (const item of value) keysOf(item, seen);
        } else if (value !== null && typeof value === 'object') {
          for (const [k, v] of Object.entries(value)) {
            seen.add(k);
            keysOf(v, seen);
          }
        }
        return seen;
      };

      const list = await app.inject({
        method: 'GET',
        url: '/api/v1/members',
        headers: ownerHeaders(),
      });
      expect(list.statusCode).toBe(200);
      expect([...keysOf(JSON.parse(list.body))]).toEqual(
        expect.not.arrayContaining(BANNED_KEYS),
      );
      expect(list.body).not.toContain('ABCPE1234F');

      const me = await app.inject({
        method: 'GET',
        url: '/api/v1/users/me',
        headers: { authorization: `Bearer ${bearerFor(employeeA)}` },
      });
      expect(me.statusCode).toBe(200);
      expect([...keysOf(JSON.parse(me.body))]).toEqual(
        expect.not.arrayContaining(BANNED_KEYS),
      );
      expect(me.body).not.toContain('ABCPE1234F');
      expect(me.body).not.toContain('101234567890');
      expect(me.body).not.toContain('Ramesh Sharma');
    },
  );

  // ------------------------------------------------------------- 23-2 legs
  // The leave-type catalog (CAP-12): config CRUD + the typing the payroll
  // run's LOP read will join on. The JOIN under test mirrors the day-status
  // grid reader exactly: leave_request_days ⋈ leave_requests (approved
  // states) ⋈ leave_types for the paid marking.

  const casualLeave: { id: string } = { id: '' };
  const unpaidLeave: { id: string } = { id: '' };

  /** Catalog rows of the throwaway tenant, by the fixed code. */
  async function leaveTypeRowByCode(
    code: string,
  ): Promise<Record<string, unknown>> {
    const { rows } = await pool.query<{
      id: string;
      name: string;
      paid: boolean;
      code: string | null;
    }>(
      `select id::text, name, paid, code
         from public.leave_types
        where tenant_id = $1 and code = $2`,
      [tenant, code],
    );
    if (!rows[0]) {
      throw new Error(`leave type "${code}" missing in tenant ${tenant}`);
    }
    return rows[0];
  }

  /**
   * The JOIN shape the payroll run mirrors (grid-reader.ts): day rows in the
   * approved states ⋈ their request ⋈ the type's paid flag — with NULL
   * reading as paid (`coalesce`), which is the run's contract for untyped
   * requests. The raw link itself is asserted separately by leaveTypingOf.
   */
  async function typedLeaveJoin(
    employeeId: string,
    states: string[] = ['approved'],
  ): Promise<Array<{ leave_date: string; paid: boolean }>> {
    const { rows } = await pool.query<{
      leave_date: string;
      paid: boolean;
    }>(
      `select d.leave_date::text as leave_date, coalesce(t.paid, true) as paid
         from public.leave_request_days d
         join public.leave_requests r on r.id = d.leave_request_id
         left join public.leave_types t on t.id = r.leave_type_id
        where r.tenant_id = $1 and d.employee_id = $2
          and d.state = any($3::text[])
        order by d.leave_date`,
      [tenant, employeeId, states],
    );
    return rows;
  }

  /** A request's typing link, straight from the row. */
  async function leaveTypingOf(
    requestId: string,
  ): Promise<{ leave_type_id: string | null; paid: boolean | null }> {
    const { rows } = await pool.query<{
      leave_type_id: string | null;
      paid: boolean | null;
    }>(
      `select r.leave_type_id::text as leave_type_id, t.paid
         from public.leave_requests r
         left join public.leave_types t on t.id = r.leave_type_id
        where r.tenant_id = $1 and r.id = $2`,
      [tenant, requestId],
    );
    if (!rows[0]) {
      throw new Error(`leave request ${requestId} missing in tenant ${tenant}`);
    }
    return rows[0];
  }

  /** Seed one request + its day rows directly (the admin-client idiom). */
  async function seedLeaveRequest(input: {
    dates: string[];
    state: 'pending' | 'approved';
    leaveTypeId?: string | null;
    employeeId?: string;
    part?: 'full_day' | 'first_half' | 'second_half';
  }): Promise<string> {
    const employeeId = input.employeeId ?? employeeA;
    const created = must(
      (await admin
        .from('leave_requests')
        .insert({
          tenant_id: tenant,
          employee_id: employeeId,
          request_id: randomUUID(),
          start_date: input.dates[0],
          end_date: input.dates[input.dates.length - 1],
          part: input.part ?? 'full_day',
          reason: 'journey leave',
          created_by: owner,
          leave_type_id: input.leaveTypeId ?? null,
        })
        .select('id')
        .single()) as {
        data: { id: string } | null;
        error: { message: string } | null;
      },
    ).id;
    must(
      (await admin.from('leave_request_days').insert(
        input.dates.map((d) => ({
          tenant_id: tenant,
          leave_request_id: created,
          employee_id: employeeId,
          leave_date: d,
          state: input.state,
        })),
      )) as { data: unknown; error: { message: string } | null },
    );
    return created;
  }

  maybeIt(
    '23-2 — the FIXED catalog ships seeded: the owner reads it, the ids ride the journey',
    async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/attendance/leave/types',
        headers: ownerHeaders(),
      });
      expect(res.statusCode).toBe(200);
      const rows = JSON.parse(res.body) as Array<{
        id: string;
        code: string | null;
        name: string;
        accrualMode: string | null;
        accrualDays: number;
        carryForward: boolean;
        allowOverBalance: boolean;
        paid: boolean;
        enabled: boolean;
        configurable: boolean;
      }>;
      // The migration ensured exactly the fixed four — all enabled, with
      // the canonical shapes, no remnants in a fresh tenant.
      expect(rows.map((r) => r.code).sort()).toEqual([
        'bereavement',
        'comp_off',
        'earned',
        'sick',
      ]);
      const earned = rows.find((r) => r.code === 'earned')!;
      const sick = rows.find((r) => r.code === 'sick')!;
      expect(earned).toMatchObject({
        name: 'Earned Leave',
        accrualMode: 'monthly',
        accrualDays: 1,
        carryForward: true,
        allowOverBalance: false,
        paid: true,
        enabled: true,
        configurable: true,
      });
      expect(sick).toMatchObject({
        name: 'Sick Leave',
        accrualMode: 'monthly',
        accrualDays: 0.5,
        carryForward: false,
        paid: true,
        enabled: true,
      });
      expect(rows.find((r) => r.code === 'bereavement')).toMatchObject({
        name: 'Bereavement',
        accrualMode: 'annual',
        accrualDays: 0,
        paid: true,
        enabled: true,
      });
      expect(rows.find((r) => r.code === 'comp_off')).toMatchObject({
        name: 'Comp-Off',
        accrualMode: 'none',
        accrualDays: 0,
        paid: true,
        enabled: true,
      });
      // The journey's typing legs ride the shipped rows: sick plays the
      // paid-typed type until the reclassifying leg flips it; earned plays
      // the unpaid one (the next leg flips it before the first seed).
      casualLeave.id = sick.id;
      unpaidLeave.id = earned.id;
    },
  );

  maybeIt(
    '23-2 — values-only PATCH: the unpaid marking is set by PATCH, impossible mode values refuse, the create/delete routes are retired',
    async () => {
      // earned plays the journey's UNPAID type — the PATCH that makes it
      // so (mutable config; the run resolves the marking at execution
      // time).
      const flip = await app.inject({
        method: 'PATCH',
        url: `/api/v1/attendance/leave/types/${unpaidLeave.id}`,
        headers: ownerHeaders(),
        payload: { paid: false },
      });
      expect(flip.statusCode).toBe(200);
      expect(await leaveTypeRowByCode('earned')).toMatchObject({ paid: false });

      // The fixed catalog refuses what its modes cannot mean: an annual
      // grant never carries forward, Comp-Off has no accrual to configure.
      const bereavementId = (await leaveTypeRowByCode('bereavement'))[
        'id'
      ] as string;
      const compOffId = (await leaveTypeRowByCode('comp_off'))['id'] as string;
      const cfRefused = await app.inject({
        method: 'PATCH',
        url: `/api/v1/attendance/leave/types/${bereavementId}`,
        headers: ownerHeaders(),
        payload: { carryForward: true },
      });
      expect(cfRefused.statusCode).toBe(422);
      expect(cfRefused.body).toContain('carry forward');
      const accrualRefused = await app.inject({
        method: 'PATCH',
        url: `/api/v1/attendance/leave/types/${compOffId}`,
        headers: ownerHeaders(),
        payload: { accrualDays: 1 },
      });
      expect(accrualRefused.statusCode).toBe(422);
      expect(accrualRefused.body).toContain('no accrual to configure');

      // The catalog cannot grow or shrink: both retired routes answer 404.
      const retiredPost = await app.inject({
        method: 'POST',
        url: '/api/v1/attendance/leave/types',
        headers: ownerHeaders(),
        payload: { name: 'Casual Leave' },
      });
      expect(retiredPost.statusCode).toBe(404);
      const retiredDelete = await app.inject({
        method: 'DELETE',
        url: `/api/v1/attendance/leave/types/${unpaidLeave.id}`,
        headers: ownerHeaders(),
      });
      expect(retiredDelete.statusCode).toBe(404);
      const { rows } = await pool.query<{ n: number }>(
        'select count(*)::int as n from public.leave_types where tenant_id = $1',
        [tenant],
      );
      expect(rows[0].n).toBe(4); // the catalog did not grow
    },
  );

  maybeIt(
    '23-2 — typing an approved leave writes the link and the run JOIN reads it',
    async () => {
      // Oct 13-15 — the canonical fixture's unpaid-leave dates.
      const requestId = await seedLeaveRequest({
        dates: ['2026-10-13', '2026-10-14', '2026-10-15'],
        state: 'approved',
      });

      // Untyped first: NULL reads paid, so the JOIN shows paid even before typing.
      const before = await typedLeaveJoin(employeeA);
      expect(before.map((r) => r.leave_date)).toEqual([
        '2026-10-13',
        '2026-10-14',
        '2026-10-15',
      ]);
      expect(before.every((r) => r.paid === true)).toBe(true);

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/attendance/leave/${requestId}/type`,
        headers: ownerHeaders(),
        payload: { leaveTypeId: casualLeave.id },
      });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toMatchObject({
        requestId,
        leaveTypeId: casualLeave.id,
        paid: true,
      });
      const typing = await leaveTypingOf(requestId);
      expect(typing.leave_type_id).toBe(casualLeave.id);

      const join = await typedLeaveJoin(employeeA);
      expect(join).toHaveLength(3);
      expect(join.every((r) => r.paid === true)).toBe(true);
    },
  );

  maybeIt(
    '23-2 — reclassifying a type flips what the run JOIN reads (mutable config, no snapshot)',
    async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/attendance/leave/types/${casualLeave.id}`,
        headers: ownerHeaders(),
        payload: { paid: false },
      });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toMatchObject({ paid: false });

      const join = await typedLeaveJoin(employeeA);
      expect(join).toHaveLength(3);
      expect(join.every((r) => r.paid === false)).toBe(true);
    },
  );

  maybeIt(
    '23-2 — rejected day rows drop out of the approved-only JOIN',
    async () => {
      // A typed PENDING request (Oct 20-21, typed at insert): the approved-only
      // JOIN must not read it yet.
      const pendingId = await seedLeaveRequest({
        dates: ['2026-10-20', '2026-10-21'],
        state: 'pending',
        leaveTypeId: unpaidLeave.id,
      });
      expect(await typedLeaveJoin(employeeA)).toHaveLength(3); // Oct 13-15 only

      // The rejection is seeded at SQL level (bypassing the API — the
      // owner-reject route is Epic 17's own suite): the day rows flip
      // pending → rejected, the legal transition, while the request row
      // itself stays pending. What this leg exercises is the JOIN, not the
      // reject endpoint.
      const { rowCount } = await pool.query(
        `update public.leave_request_days
            set state = 'rejected'
          where leave_request_id = $1 and state = 'pending'`,
        [pendingId],
      );
      expect(rowCount).toBe(2);

      // Rejected (and any non-approved state) never reaches the LOP join.
      const join = await typedLeaveJoin(employeeA);
      expect(join).toHaveLength(3);
      const rejected = await typedLeaveJoin(employeeA, [
        'pending',
        'approved',
        'rejected',
        'cancelled',
        'revoked',
      ]);
      expect(rejected.map((r) => r.leave_date)).toEqual([
        '2026-10-13',
        '2026-10-14',
        '2026-10-15',
        '2026-10-20',
        '2026-10-21',
      ]);
    },
  );

  maybeIt(
    '23-2 — a disabled type cannot be set on requests: the re-type guard (the delete route retired)',
    async () => {
      // The fixture's Oct 6-7 approved days (typed earned-as-unpaid) —
      // seeded exactly as the old delete leg did; they feed the run.
      const seededId = await seedLeaveRequest({
        dates: ['2026-10-06', '2026-10-07'],
        state: 'approved',
        leaveTypeId: unpaidLeave.id,
      });

      // Disable Comp-Off, then try to SET it on the request: refused 422,
      // the link untouched. Re-enabling restores the catalog for the later
      // legs (Comp-Off must be applicable).
      const compOffId = (await leaveTypeRowByCode('comp_off'))['id'] as string;
      const disable = await app.inject({
        method: 'PATCH',
        url: `/api/v1/attendance/leave/types/${compOffId}`,
        headers: ownerHeaders(),
        payload: { enabled: false },
      });
      expect(disable.statusCode).toBe(200);
      const guarded = await app.inject({
        method: 'PATCH',
        url: `/api/v1/attendance/leave/${seededId}/type`,
        headers: ownerHeaders(),
        payload: { leaveTypeId: compOffId },
      });
      expect(guarded.statusCode).toBe(422);
      expect(
        (JSON.parse(guarded.body) as { error_code: string }).error_code,
      ).toBe('LEAVE_TYPE_DISABLED');
      expect(await leaveTypingOf(seededId)).toMatchObject({
        leave_type_id: unpaidLeave.id,
      });
      const reEnable = await app.inject({
        method: 'PATCH',
        url: `/api/v1/attendance/leave/types/${compOffId}`,
        headers: ownerHeaders(),
        payload: { enabled: true },
      });
      expect(reEnable.statusCode).toBe(200);
    },
  );

  maybeIt(
    '23-2 — an employee token is 403 on the catalog, and apply names an unknown type 404 without leaving a request',
    async () => {
      const employeeHeaders = () => ({
        authorization: `Bearer ${bearerFor(employeeA)}`,
      });
      const list = await app.inject({
        method: 'GET',
        url: '/api/v1/attendance/leave/types',
        headers: employeeHeaders(),
      });
      expect(list.statusCode).toBe(403);

      const patch = await app.inject({
        method: 'PATCH',
        url: `/api/v1/attendance/leave/types/${casualLeave.id}`,
        headers: employeeHeaders(),
        payload: { paid: true },
      });
      expect(patch.statusCode).toBe(403);

      const applyRequestId = randomUUID();
      const apply = await app.inject({
        method: 'POST',
        url: '/api/v1/attendance/me/leave',
        headers: {
          ...employeeHeaders(),
          'x-idempotency-key': applyRequestId,
        },
        payload: {
          startDate: '2026-11-20',
          endDate: '2026-11-20',
          reason: 'journey apply',
          leaveTypeId: randomUUID(), // no such type in this company
        },
      });
      expect(apply.statusCode).toBe(404);
      expect(
        (JSON.parse(apply.body) as { error_code: string }).error_code,
      ).toBe('RESOURCE_NOT_FOUND');

      const { rows } = await pool.query<{ n: number }>(
        'select count(*)::int as n from public.leave_requests where tenant_id = $1 and request_id = $2',
        [tenant, applyRequestId],
      );
      expect(rows[0].n).toBe(0); // the refused apply left nothing behind
    },
  );
  // ------------------------------------------------------------- 23-3 legs
  // The component library and per-employee salary structures (CAP-1, CAP-2).
  // Component ids are captured from the API answers; every structure line
  // references them, mirroring how the run engine will resolve config.

  const basicComp: { id: string } = { id: '' };
  const hraComp: { id: string } = { id: '' };
  const specialComp: { id: string } = { id: '' };
  const unusedComp: { id: string } = { id: '' };

  const structuresUrl = (userId: string) =>
    `/api/v1/members/${userId}/salary-structures`;
  const componentsUrl = '/api/v1/payroll/components';

  /** The employee's stored structure rows, straight from the DB. */
  async function structureRowsOf(
    userId: string,
  ): Promise<Array<Record<string, unknown>>> {
    const { rows } = await pool.query<{
      effective_from: string;
      lines: unknown;
      created_at: Date;
    }>(
      `select s.effective_from::text as effective_from, s.lines, s.created_at
         from public.salary_structures s
         join public.memberships m on m.id = s.membership_id
        where s.tenant_id = $1 and m.user_id = $2
        order by s.effective_from`,
      [tenant, userId],
    );
    return rows;
  }

  async function structureAuditCount(targetUserId: string): Promise<number> {
    const { rows } = await pool.query<{ n: number }>(
      `select count(*)::int as n from public.audit_log
        where tenant_id = $1 and action = 'payroll.structure_saved'
          and target_user_id = $2`,
      [tenant, targetUserId],
    );
    return rows[0].n;
  }

  maybeIt(
    '23-3 — the owner builds the fixture library: Basic designated, HRA beside it',
    async () => {
      const basic = await app.inject({
        method: 'POST',
        url: componentsUrl,
        headers: ownerHeaders(),
        payload: { name: 'Basic', isBasic: true },
      });
      expect(basic.statusCode).toBe(201);
      const basicBody = JSON.parse(basic.body) as {
        id: string;
        isBasic: boolean;
      };
      expect(basicBody.isBasic).toBe(true);
      basicComp.id = basicBody.id;

      const hra = await app.inject({
        method: 'POST',
        url: componentsUrl,
        headers: ownerHeaders(),
        payload: { name: 'HRA' },
      });
      expect(hra.statusCode).toBe(201);
      const hraBody = JSON.parse(hra.body) as { id: string; isBasic: boolean };
      expect(hraBody.isBasic).toBe(false);
      hraComp.id = hraBody.id;

      const { rows } = await pool.query(
        `select name, is_basic, active from public.salary_components
          where tenant_id = $1 order by name`,
        [tenant],
      );
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({
        name: 'Basic',
        is_basic: true,
        active: true,
      });
      expect(rows[1]).toMatchObject({
        name: 'HRA',
        is_basic: false,
        active: true,
      });
    },
  );

  maybeIt(
    '23-3 — exactly one basic: a second designation is refused naming the current one',
    async () => {
      const second = await app.inject({
        method: 'POST',
        url: componentsUrl,
        headers: ownerHeaders(),
        payload: { name: 'Other', isBasic: true },
      });
      expect(second.statusCode).toBe(409);
      expect(
        (JSON.parse(second.body) as { error_code: string }).error_code,
      ).toBe('BASIC_COMPONENT_EXISTS');
      expect(
        (JSON.parse(second.body) as { message: string }).message,
      ).toContain('"Basic"');

      const { rows } = await pool.query<{ n: number }>(
        'select count(*)::int as n from public.salary_components where tenant_id = $1',
        [tenant],
      );
      expect(rows[0].n).toBe(2); // the refused create left nothing behind
    },
  );

  maybeIt(
    '23-3 — variant A: basic 20,000 + HRA 40% saves with computed 8,000.00, and an identical re-save touches nothing',
    async () => {
      const lines = [
        { componentId: basicComp.id, amount: '20000.00' },
        {
          componentId: hraComp.id,
          formula: {
            kind: 'percent-of',
            percent: 40,
            of: { kind: 'component', componentId: basicComp.id },
          },
        },
      ];
      const res = await app.inject({
        method: 'PUT',
        url: structuresUrl(employeeA),
        headers: ownerHeaders(),
        payload: { effectiveFrom: '2026-09-01', lines },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body) as {
        effectiveFrom: string;
        lines: Array<{ componentName: string; computedAmount?: string }>;
      };
      expect(body.effectiveFrom).toBe('2026-09-01');
      expect(body.lines.map((l) => l.computedAmount)).toEqual([
        '20000.00',
        '8000.00',
      ]);
      expect(body.lines.map((l) => l.componentName)).toEqual(['Basic', 'HRA']);

      const rows = await structureRowsOf(employeeA);
      expect(rows).toHaveLength(1);
      const stored = rows[0]['lines'] as Array<Record<string, unknown>>;
      expect(stored[0]).toEqual({
        componentId: basicComp.id,
        amount: '20000.00',
      });
      expect(stored[1]['componentId']).toBe(hraComp.id);
      expect(stored[1]['formula']).toMatchObject({
        kind: 'percent-of',
        percent: 40,
      });

      // The identical re-save: still one row, one audit entry, row untouched.
      const repeat = await app.inject({
        method: 'PUT',
        url: structuresUrl(employeeA),
        headers: ownerHeaders(),
        payload: { effectiveFrom: '2026-09-01', lines },
      });
      expect(repeat.statusCode).toBe(200);
      expect(await structureRowsOf(employeeA)).toHaveLength(1);
      expect(await structureAuditCount(employeeA)).toBe(1);
      expect(String((await structureRowsOf(employeeA))[0]['created_at'])).toBe(
        String(rows[0]['created_at']),
      );
    },
  );

  maybeIt(
    '23-3 — a structure without the basic component is refused in plain English',
    async () => {
      const res = await app.inject({
        method: 'PUT',
        url: structuresUrl(employeeA),
        headers: ownerHeaders(),
        payload: {
          effectiveFrom: '2026-09-01',
          lines: [
            {
              componentId: hraComp.id,
              formula: {
                kind: 'percent-of',
                percent: 40,
                of: { kind: 'component', componentId: basicComp.id },
              },
            },
          ],
        },
      });
      expect(res.statusCode).toBe(422);
      expect(res.body).toContain('basic');
      expect(await structureRowsOf(employeeA)).toHaveLength(1);
    },
  );

  maybeIt(
    '23-3 — an invented calendar date is refused (a real parse, not a regex)',
    async () => {
      const res = await app.inject({
        method: 'PUT',
        url: structuresUrl(employeeA),
        headers: ownerHeaders(),
        payload: {
          effectiveFrom: '2026-02-30',
          lines: [{ componentId: basicComp.id, amount: '20000.00' }],
        },
      });
      expect(res.statusCode).toBe(422);
      expect(res.body).toContain('effectiveFrom');
    },
  );

  maybeIt(
    '23-3 — a formula cycle is refused naming the chain; the last valid save survives the failed edit',
    async () => {
      const special = await app.inject({
        method: 'POST',
        url: componentsUrl,
        headers: ownerHeaders(),
        payload: { name: 'Special' },
      });
      expect(special.statusCode).toBe(201);
      specialComp.id = (JSON.parse(special.body) as { id: string }).id;

      // A valid three-line set first: Special is a flat amount. Dated
      // December so the fixture months (September = variant A, later
      // November) stay untouched by this leg's config.
      const valid = await app.inject({
        method: 'PUT',
        url: structuresUrl(employeeA),
        headers: ownerHeaders(),
        payload: {
          effectiveFrom: '2026-12-01',
          lines: [
            { componentId: basicComp.id, amount: '20000.00' },
            {
              componentId: hraComp.id,
              formula: {
                kind: 'percent-of',
                percent: 40,
                of: { kind: 'component', componentId: basicComp.id },
              },
            },
            { componentId: specialComp.id, amount: '5000.00' },
          ],
        },
      });
      expect(valid.statusCode).toBe(200);

      // The edit that would close the loop: HRA from Special, Special from
      // HRA. The whole set is re-checked and the chain is named.
      const cycle = await app.inject({
        method: 'PUT',
        url: structuresUrl(employeeA),
        headers: ownerHeaders(),
        payload: {
          effectiveFrom: '2026-12-01',
          lines: [
            { componentId: basicComp.id, amount: '20000.00' },
            {
              componentId: hraComp.id,
              formula: {
                kind: 'percent-of',
                percent: 40,
                of: { kind: 'component', componentId: specialComp.id },
              },
            },
            {
              componentId: specialComp.id,
              formula: { kind: 'component', componentId: hraComp.id },
            },
          ],
        },
      });
      expect(cycle.statusCode).toBe(422);
      expect((JSON.parse(cycle.body) as { message: string }).message).toContain(
        '"HRA" → "Special" → "HRA"',
      );

      // The failed edit left the last valid save standing (the September
      // fixture row plus this leg's December revision — nothing else).
      const rows = await structureRowsOf(employeeA);
      expect(rows.map((r) => r['effective_from'])).toEqual([
        '2026-09-01',
        '2026-12-01',
      ]);
      const stored = rows[1]['lines'] as Array<Record<string, unknown>>;
      expect(stored[2]).toEqual({
        componentId: specialComp.id,
        amount: '5000.00',
      });

      // A CHANGED same-date save replaces the dated row in place: still one
      // December row, and the service stamped updated_at (no trigger exists).
      const changed = await app.inject({
        method: 'PUT',
        url: structuresUrl(employeeA),
        headers: ownerHeaders(),
        payload: {
          effectiveFrom: '2026-12-01',
          lines: [
            { componentId: basicComp.id, amount: '20000.00' },
            {
              componentId: hraComp.id,
              formula: {
                kind: 'percent-of',
                percent: 40,
                of: { kind: 'component', componentId: basicComp.id },
              },
            },
            { componentId: specialComp.id, amount: '6000.00' },
          ],
        },
      });
      expect(changed.statusCode).toBe(200);
      expect(
        (
          JSON.parse(changed.body) as {
            lines: Array<{ computedAmount?: string }>;
          }
        ).lines[2].computedAmount,
      ).toBe('6000.00');
      const afterChange = await structureRowsOf(employeeA);
      expect(afterChange.map((r) => r['effective_from'])).toEqual([
        '2026-09-01',
        '2026-12-01',
      ]);
      const decRow = afterChange[1] as unknown as {
        created_at: string;
        updated_at: string;
      };
      expect(decRow.updated_at).not.toBe(decRow.created_at);
      const changedStored = afterChange[1]['lines'] as Array<
        Record<string, unknown>
      >;
      expect(changedStored[2]).toEqual({
        componentId: specialComp.id,
        amount: '6000.00',
      });
      // Three real changes: the Sep save, the Dec create, the Dec replace.
      expect(await structureAuditCount(employeeA)).toBe(3);
    },
  );

  maybeIt(
    '23-3 — division by a zero amount and a negative formula are refused',
    async () => {
      const zero = await app.inject({
        method: 'POST',
        url: componentsUrl,
        headers: ownerHeaders(),
        payload: { name: 'Zero Rate' },
      });
      expect(zero.statusCode).toBe(201);
      const zeroId = (JSON.parse(zero.body) as { id: string }).id;

      const divByZero = await app.inject({
        method: 'PUT',
        url: structuresUrl(employeeA),
        headers: ownerHeaders(),
        payload: {
          effectiveFrom: '2026-09-01',
          lines: [
            { componentId: basicComp.id, amount: '20000.00' },
            { componentId: zeroId, amount: '0.00' },
            {
              componentId: hraComp.id,
              formula: {
                kind: 'binary',
                op: '/',
                left: { kind: 'const', value: 100 },
                right: { kind: 'component', componentId: zeroId },
              },
            },
          ],
        },
      });
      expect(divByZero.statusCode).toBe(422);
      expect(divByZero.body).toContain('divides by zero');

      const negative = await app.inject({
        method: 'PUT',
        url: structuresUrl(employeeA),
        headers: ownerHeaders(),
        payload: {
          effectiveFrom: '2026-09-01',
          lines: [
            { componentId: basicComp.id, amount: '20000.00' },
            {
              componentId: hraComp.id,
              formula: {
                kind: 'binary',
                op: '-',
                left: { kind: 'component', componentId: basicComp.id },
                right: { kind: 'const', value: 25000 },
              },
            },
          ],
        },
      });
      expect(negative.statusCode).toBe(422);
      expect(negative.body).toContain('negative');

      // Neither refusal left a row: the September fixture row and the
      // December revision stand, nothing else.
      expect(await structureRowsOf(employeeA)).toHaveLength(2);
    },
  );

  maybeIt(
    '23-3 — variant F: the 2026-11-01 revision coexists with 2026-09-01 (both rows, both readable)',
    async () => {
      const res = await app.inject({
        method: 'PUT',
        url: structuresUrl(employeeA),
        headers: ownerHeaders(),
        payload: {
          effectiveFrom: '2026-11-01',
          lines: [
            { componentId: basicComp.id, amount: '22000.00' },
            {
              componentId: hraComp.id,
              formula: {
                kind: 'percent-of',
                percent: 40,
                of: { kind: 'component', componentId: basicComp.id },
              },
            },
          ],
        },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body) as {
        lines: Array<{ computedAmount?: string }>;
      };
      expect(body.lines.map((l) => l.computedAmount)).toEqual([
        '22000.00',
        '8800.00',
      ]);

      const read = await app.inject({
        method: 'GET',
        url: structuresUrl(employeeA),
        headers: ownerHeaders(),
      });
      expect(read.statusCode).toBe(200);
      const revisions = JSON.parse(read.body) as Array<{
        effectiveFrom: string;
        lines: Array<{ computedAmount?: string }>;
      }>;
      expect(revisions.map((r) => r.effectiveFrom)).toEqual([
        '2026-09-01',
        '2026-11-01',
        '2026-12-01',
      ]);
      // September's revision still answers its own numbers (the whole-month
      // rule's anchor): the run resolves per month from these rows.
      expect(revisions[0].lines.map((l) => l.computedAmount)).toEqual([
        '20000.00',
        '8000.00',
      ]);
      expect(await structureRowsOf(employeeA)).toHaveLength(3);
    },
  );

  maybeIt(
    '23-3 — renames reach the read at once; deactivation is refused listing the employee; an unused component retires',
    async () => {
      const rename = await app.inject({
        method: 'PATCH',
        url: `${componentsUrl}/${hraComp.id}`,
        headers: ownerHeaders(),
        payload: { name: 'House Rent' },
      });
      expect(rename.statusCode).toBe(200);
      expect((JSON.parse(rename.body) as { name: string }).name).toBe(
        'House Rent',
      );

      const read = await app.inject({
        method: 'GET',
        url: structuresUrl(employeeA),
        headers: ownerHeaders(),
      });
      const revisions = JSON.parse(read.body) as Array<{
        lines: Array<{ componentName: string }>;
      }>;
      expect(revisions[0].lines[1].componentName).toBe('House Rent');

      // The owner-side library read closes the leg (after the retire below)
      // so every component created here is in the answer.
      const refuse = await app.inject({
        method: 'PATCH',
        url: `${componentsUrl}/${hraComp.id}`,
        headers: ownerHeaders(),
        payload: { active: false },
      });
      expect(refuse.statusCode).toBe(409);
      expect(
        (JSON.parse(refuse.body) as { error_code: string }).error_code,
      ).toBe('SALARY_COMPONENT_IN_USE');
      expect(refuse.body).toContain('payroll journey 1'); // Employee A's user name
      const after = await pool.query<{ active: boolean }>(
        'select active from public.salary_components where id = $1',
        [hraComp.id],
      );
      expect(after.rows[0]['active']).toBe(true);

      const unused = await app.inject({
        method: 'POST',
        url: componentsUrl,
        headers: ownerHeaders(),
        payload: { name: 'Unused Allowance' },
      });
      expect(unused.statusCode).toBe(201);
      unusedComp.id = (JSON.parse(unused.body) as { id: string }).id;
      const retire = await app.inject({
        method: 'PATCH',
        url: `${componentsUrl}/${unusedComp.id}`,
        headers: ownerHeaders(),
        payload: { active: false },
      });
      expect(retire.statusCode).toBe(200);
      expect((JSON.parse(retire.body) as { active: boolean }).active).toBe(
        false,
      );

      // The owner-side library read closes the leg: name-ascending with live
      // flags — the renamed HRA answers its new name, the retired one its
      // inactivity.
      const library = await app.inject({
        method: 'GET',
        url: componentsUrl,
        headers: ownerHeaders(),
      });
      expect(library.statusCode).toBe(200);
      const libraryBody = JSON.parse(library.body) as Array<{
        name: string;
        isBasic: boolean;
        active: boolean;
      }>;
      expect(libraryBody.map((c) => c.name)).toEqual([
        'Basic',
        'House Rent',
        'Special',
        'Unused Allowance',
        'Zero Rate',
      ]);
      expect(libraryBody[0]).toMatchObject({ isBasic: true, active: true });
      expect(libraryBody[3]).toMatchObject({ active: false });
    },
  );

  maybeIt(
    '23-3 — a deactivated component cannot re-enter a structure; unknown components are refused',
    async () => {
      const res = await app.inject({
        method: 'PUT',
        url: structuresUrl(employeeA),
        headers: ownerHeaders(),
        payload: {
          effectiveFrom: '2026-10-01',
          lines: [
            { componentId: basicComp.id, amount: '20000.00' },
            { componentId: unusedComp.id, amount: '1000.00' },
          ],
        },
      });
      expect(res.statusCode).toBe(422);
      expect(res.body).toContain('deactivated');

      const unknown = await app.inject({
        method: 'PUT',
        url: structuresUrl(employeeA),
        headers: ownerHeaders(),
        payload: {
          effectiveFrom: '2026-10-01',
          lines: [
            { componentId: basicComp.id, amount: '20000.00' },
            {
              componentId: '99999999-9999-4999-8999-999999999999',
              amount: '1000.00',
            },
          ],
        },
      });
      expect(unknown.statusCode).toBe(422);
      expect(unknown.body).toContain('not in your company library');
      expect(await structureRowsOf(employeeA)).toHaveLength(3);
    },
  );

  maybeIt(
    '23-3 — another company admin gets 404 on our member; an employee token is 403 on the config surface',
    async () => {
      const foreign = await app.inject({
        method: 'PUT',
        url: structuresUrl(employeeA),
        headers: { authorization: `Bearer ${bearerFor(otherOwner)}` },
        payload: {
          effectiveFrom: '2026-10-01',
          lines: [{ componentId: basicComp.id, amount: '20000.00' }],
        },
      });
      expect(foreign.statusCode).toBe(404);
      expect(
        (JSON.parse(foreign.body) as { error_code: string }).error_code,
      ).toBe('RESOURCE_NOT_FOUND');
      expect(await structureRowsOf(employeeA)).toHaveLength(3);

      const employeeHeaders = () => ({
        authorization: `Bearer ${bearerFor(employeeA)}`,
      });
      const list = await app.inject({
        method: 'GET',
        url: componentsUrl,
        headers: employeeHeaders(),
      });
      expect(list.statusCode).toBe(403);

      const ownWrite = await app.inject({
        method: 'PUT',
        url: structuresUrl(employeeA),
        headers: employeeHeaders(),
        payload: {
          effectiveFrom: '2026-10-01',
          lines: [{ componentId: basicComp.id, amount: '20000.00' }],
        },
      });
      expect(ownWrite.statusCode).toBe(403);
      expect(await structureRowsOf(employeeA)).toHaveLength(3);

      // A platform admin (staff, no company) configures no tenant's payroll:
      // both surfaces answer 403, same as an employee's token.
      const staffHeaders = () => ({
        authorization: `Bearer ${bearerFor(platformAdmin)}`,
      });
      const staffList = await app.inject({
        method: 'GET',
        url: componentsUrl,
        headers: staffHeaders(),
      });
      expect(staffList.statusCode).toBe(403);

      const staffWrite = await app.inject({
        method: 'PUT',
        url: structuresUrl(employeeA),
        headers: staffHeaders(),
        payload: {
          effectiveFrom: '2026-10-01',
          lines: [{ componentId: basicComp.id, amount: '20000.00' }],
        },
      });
      expect(staffWrite.statusCode).toBe(403);
      expect(await structureRowsOf(employeeA)).toHaveLength(3);
    },
  );

  // ------------------------------------------------------------- 23-4 legs
  // The calendar, the month-status read, and the state-rules flag (CAP-4,
  // CAP-8). Fixture facts carried in from earlier legs: employee A joined
  // 2026-09-01 and is the only active employee with a join date (C is
  // removed, D/E have none), so the main tenant's first payroll month is
  // 2026-09 and the stranger tenant has no bound at all.

  /** The tenant's stored calendar revisions, oldest effective date first. */
  async function calendarRowsOf(
    tenantId = tenant,
  ): Promise<Array<Record<string, unknown>>> {
    const { rows } = await pool.query<Record<string, unknown>>(
      `select effective_from::text as effective_from, divisor_convention,
              cutoff_day, pay_date
         from public.payroll_calendar
        where tenant_id = $1
        order by effective_from`,
      [tenantId],
    );
    return rows;
  }

  async function payrollAuditCount(action: string): Promise<number> {
    const { rows } = await pool.query<{ n: number }>(
      `select count(*)::int as n from public.audit_log
        where tenant_id = $1 and action = $2`,
      [tenant, action],
    );
    return rows[0].n;
  }

  async function stateRulesRowOf(
    tenantId = tenant,
  ): Promise<Record<string, unknown>> {
    const { rows } = await pool.query<Record<string, unknown>>(
      `select notified, updated_at from public.payroll_state_rules
        where tenant_id = $1`,
      [tenantId],
    );
    return rows[0];
  }

  maybeIt(
    '23-4 — month status answers the defaults, the bound, and the month before the bound',
    async () => {
      // A counterexample for the bound's filters: the OWNER (a company_admin)
      // joins earlier than employee A. A regression that drops the role
      // filter would answer 2026-08 here instead of the fixture's 2026-09.
      must(
        await admin
          .from('memberships')
          .update({ join_date: '2026-08-01' })
          .eq('user_id', owner)
          .eq('tenant_id', tenant),
      );

      const status = await app.inject({
        method: 'GET',
        url: '/api/v1/payroll/months/2026-10',
        headers: ownerHeaders(),
      });
      expect(status.statusCode).toBe(200);
      expect(JSON.parse(status.body)).toMatchObject({
        month: '2026-10',
        divisorConvention: 'fixed-26',
        cutoffDay: 25,
        payDate: 1,
        effectiveFrom: null,
        locked: false,
        firstPayrollMonth: '2026-09',
        notRunnableReason: null,
      });
      expect(await calendarRowsOf()).toHaveLength(0);

      // A month before the bound is not runnable, naming the bound.
      const early = await app.inject({
        method: 'GET',
        url: '/api/v1/payroll/months/2026-08',
        headers: ownerHeaders(),
      });
      expect(early.statusCode).toBe(200);
      const earlyBody = JSON.parse(early.body) as { notRunnableReason: string };
      expect(earlyBody.notRunnableReason).toContain('2026-09');
      expect(earlyBody.notRunnableReason).toContain('no payroll history');
    },
  );

  maybeIt(
    '23-4 — a dated revision governs from its month; September stays on defaults',
    async () => {
      const put = await app.inject({
        method: 'PUT',
        url: '/api/v1/payroll/calendar',
        headers: ownerHeaders(),
        payload: {
          effectiveFrom: '2026-10-01',
          divisorConvention: 'fixed-30',
          cutoffDay: 20,
          payDate: 5,
        },
      });
      expect(put.statusCode).toBe(200);
      expect(JSON.parse(put.body)).toMatchObject({
        effectiveFrom: '2026-10-01',
        divisorConvention: 'fixed-30',
        cutoffDay: 20,
        payDate: 5,
      });

      const oct = await app.inject({
        method: 'GET',
        url: '/api/v1/payroll/months/2026-10',
        headers: ownerHeaders(),
      });
      expect(JSON.parse(oct.body)).toMatchObject({
        divisorConvention: 'fixed-30',
        cutoffDay: 20,
        payDate: 5,
        effectiveFrom: '2026-10-01',
        notRunnableReason: null,
      });

      // September's first day predates the row: the defaults still govern.
      // It is also the bound month itself — runnable, so no reason.
      const sep = await app.inject({
        method: 'GET',
        url: '/api/v1/payroll/months/2026-09',
        headers: ownerHeaders(),
      });
      expect(JSON.parse(sep.body)).toMatchObject({
        divisorConvention: 'fixed-26',
        cutoffDay: 25,
        payDate: 1,
        effectiveFrom: null,
        notRunnableReason: null,
      });
      expect(await payrollAuditCount('payroll.calendar_saved')).toBe(1);
    },
  );

  maybeIt(
    '23-4 — a mid-month-dated revision is invisible to its own month, governs the next',
    async () => {
      const put = await app.inject({
        method: 'PUT',
        url: '/api/v1/payroll/calendar',
        headers: ownerHeaders(),
        payload: { effectiveFrom: '2026-11-10', cutoffDay: 15 },
      });
      expect(put.statusCode).toBe(200);
      // Absent fields take the defaults, not the previous revision's values.
      expect(JSON.parse(put.body)).toMatchObject({
        effectiveFrom: '2026-11-10',
        divisorConvention: 'fixed-26',
        cutoffDay: 15,
        payDate: 1,
      });

      // November still resolves to the October row (month-start resolution).
      const nov = await app.inject({
        method: 'GET',
        url: '/api/v1/payroll/months/2026-11',
        headers: ownerHeaders(),
      });
      expect(JSON.parse(nov.body)).toMatchObject({
        divisorConvention: 'fixed-30',
        cutoffDay: 20,
        payDate: 5,
        effectiveFrom: '2026-10-01',
      });

      const dec = await app.inject({
        method: 'GET',
        url: '/api/v1/payroll/months/2026-12',
        headers: ownerHeaders(),
      });
      expect(JSON.parse(dec.body)).toMatchObject({
        divisorConvention: 'fixed-26',
        cutoffDay: 15,
        payDate: 1,
        effectiveFrom: '2026-11-10',
      });

      const list = await app.inject({
        method: 'GET',
        url: '/api/v1/payroll/calendar',
        headers: ownerHeaders(),
      });
      expect(list.statusCode).toBe(200);
      const revisions = JSON.parse(list.body) as Array<{
        effectiveFrom: string;
      }>;
      expect(revisions.map((r) => r.effectiveFrom)).toEqual([
        '2026-10-01',
        '2026-11-10',
      ]);
    },
  );

  maybeIt(
    '23-4 — February and CoW rejections refuse to write; a same-date save replaces in place',
    async () => {
      const feb = await app.inject({
        method: 'PUT',
        url: '/api/v1/payroll/calendar',
        headers: ownerHeaders(),
        payload: { effectiveFrom: '2026-12-01', cutoffDay: 29 },
      });
      expect(feb.statusCode).toBe(422);
      expect(feb.body).toContain('February');

      const cow = await app.inject({
        method: 'PUT',
        url: '/api/v1/payroll/calendar',
        headers: ownerHeaders(),
        payload: { effectiveFrom: '2026-12-01', payDate: 8 },
      });
      expect(cow.statusCode).toBe(422);
      expect(cow.body).toContain('7th day');

      const cleared = await app.inject({
        method: 'PUT',
        url: '/api/v1/payroll/calendar',
        headers: ownerHeaders(),
        payload: { effectiveFrom: '2026-12-01', cutoffDay: null },
      });
      expect(cleared.statusCode).toBe(422);
      expect(cleared.body).toContain('cannot be cleared');

      // An invented calendar date never reaches the service: the pipe
      // refuses it 422 (a 500 here would mean the constraint unwired).
      const invented = await app.inject({
        method: 'PUT',
        url: '/api/v1/payroll/calendar',
        headers: ownerHeaders(),
        payload: { effectiveFrom: '2026-02-30', cutoffDay: 20 },
      });
      expect(invented.statusCode).toBe(422);
      expect(invented.body).toContain('effectiveFrom');
      expect(await calendarRowsOf()).toHaveLength(2);
      expect(await payrollAuditCount('payroll.calendar_saved')).toBe(2);

      // An identical same-date save writes nothing.
      const noop = await app.inject({
        method: 'PUT',
        url: '/api/v1/payroll/calendar',
        headers: ownerHeaders(),
        payload: {
          effectiveFrom: '2026-10-01',
          divisorConvention: 'fixed-30',
          cutoffDay: 20,
          payDate: 5,
        },
      });
      expect(noop.statusCode).toBe(200);
      expect(await calendarRowsOf()).toHaveLength(2);
      expect(await payrollAuditCount('payroll.calendar_saved')).toBe(2);

      // A changed same-date save replaces the row — never a second one. The
      // save is a full envelope: absent fields take the DEFAULTS, not the
      // replaced revision's values.
      const replace = await app.inject({
        method: 'PUT',
        url: '/api/v1/payroll/calendar',
        headers: ownerHeaders(),
        payload: { effectiveFrom: '2026-10-01', cutoffDay: 22 },
      });
      expect(replace.statusCode).toBe(200);
      const rows = await calendarRowsOf();
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({
        effective_from: '2026-10-01',
        divisor_convention: 'fixed-26',
        cutoff_day: 22,
        pay_date: 1,
      });
      expect(await payrollAuditCount('payroll.calendar_saved')).toBe(3);

      // Naming every field restores them in the same dated slot.
      const full = await app.inject({
        method: 'PUT',
        url: '/api/v1/payroll/calendar',
        headers: ownerHeaders(),
        payload: {
          effectiveFrom: '2026-10-01',
          divisorConvention: 'fixed-30',
          cutoffDay: 22,
          payDate: 5,
        },
      });
      expect(full.statusCode).toBe(200);
      expect((await calendarRowsOf())[0]).toMatchObject({
        effective_from: '2026-10-01',
        divisor_convention: 'fixed-30',
        cutoff_day: 22,
        pay_date: 5,
      });
      expect(await payrollAuditCount('payroll.calendar_saved')).toBe(4);
    },
  );

  maybeIt(
    '23-4 — the state-rules flag persists, no-ops identically, and audits each real change',
    async () => {
      const before = await app.inject({
        method: 'GET',
        url: '/api/v1/payroll/state-rules',
        headers: ownerHeaders(),
      });
      expect(before.statusCode).toBe(200);
      expect(JSON.parse(before.body)).toMatchObject({
        notified: false,
        updatedAt: '1970-01-01T00:00:00.000Z',
      });

      const set = await app.inject({
        method: 'PUT',
        url: '/api/v1/payroll/state-rules',
        headers: ownerHeaders(),
        payload: { notified: true },
      });
      expect(set.statusCode).toBe(200);
      const setBody = JSON.parse(set.body) as { updatedAt: string };
      expect(setBody).toMatchObject({ notified: true });
      expect(await stateRulesRowOf()).toMatchObject({ notified: true });
      expect(await payrollAuditCount('payroll.state_rules_updated')).toBe(1);

      const again = await app.inject({
        method: 'PUT',
        url: '/api/v1/payroll/state-rules',
        headers: ownerHeaders(),
        payload: { notified: true },
      });
      expect(again.statusCode).toBe(200);
      const againBody = JSON.parse(again.body) as { updatedAt: string };
      expect(againBody.updatedAt).toBe(setBody.updatedAt);
      expect(await payrollAuditCount('payroll.state_rules_updated')).toBe(1);

      // The other direction is a real change and audits again.
      const unset = await app.inject({
        method: 'PUT',
        url: '/api/v1/payroll/state-rules',
        headers: ownerHeaders(),
        payload: { notified: false },
      });
      expect(unset.statusCode).toBe(200);
      expect(await stateRulesRowOf()).toMatchObject({ notified: false });
      expect(await payrollAuditCount('payroll.state_rules_updated')).toBe(2);
    },
  );

  maybeIt(
    '23-4 — another company sees only its own calendar, has no bound, and a bad month key is a 400',
    async () => {
      const strangerHeaders = () => ({
        authorization: `Bearer ${bearerFor(otherOwner)}`,
      });

      const empty = await app.inject({
        method: 'GET',
        url: '/api/v1/payroll/calendar',
        headers: strangerHeaders(),
      });
      expect(JSON.parse(empty.body)).toEqual([]);

      const status = await app.inject({
        method: 'GET',
        url: '/api/v1/payroll/months/2026-10',
        headers: strangerHeaders(),
      });
      expect(JSON.parse(status.body)).toMatchObject({
        divisorConvention: 'fixed-26',
        cutoffDay: 25,
        effectiveFrom: null,
        firstPayrollMonth: null,
      });
      expect(
        (JSON.parse(status.body) as { notRunnableReason: string })
          .notRunnableReason,
      ).toContain('joining date');

      // The stranger saves their own revision; ours is untouched.
      const put = await app.inject({
        method: 'PUT',
        url: '/api/v1/payroll/calendar',
        headers: strangerHeaders(),
        payload: { effectiveFrom: '2026-10-01', cutoffDay: 20 },
      });
      expect(put.statusCode).toBe(200);
      expect(await calendarRowsOf(tenant)).toHaveLength(2);

      // A second, EARLIER revision saved after the first — the inclusive
      // bounds (cutoff 28, pay date 7) are legal, and the list must order by
      // effective date, not save order.
      const earlier = await app.inject({
        method: 'PUT',
        url: '/api/v1/payroll/calendar',
        headers: strangerHeaders(),
        payload: { effectiveFrom: '2026-09-01', cutoffDay: 28, payDate: 7 },
      });
      expect(earlier.statusCode).toBe(200);
      expect(await calendarRowsOf(otherTenant)).toHaveLength(2);

      const strangerList = await app.inject({
        method: 'GET',
        url: '/api/v1/payroll/calendar',
        headers: strangerHeaders(),
      });
      const strangerRevisions = JSON.parse(strangerList.body) as Array<{
        effectiveFrom: string;
      }>;
      expect(strangerRevisions.map((r) => r.effectiveFrom)).toEqual([
        '2026-09-01',
        '2026-10-01',
      ]);

      const strangerSep = await app.inject({
        method: 'GET',
        url: '/api/v1/payroll/months/2026-09',
        headers: strangerHeaders(),
      });
      expect(JSON.parse(strangerSep.body)).toMatchObject({
        cutoffDay: 28,
        payDate: 7,
        effectiveFrom: '2026-09-01',
      });

      const theirs = await app.inject({
        method: 'GET',
        url: '/api/v1/payroll/months/2026-10',
        headers: strangerHeaders(),
      });
      expect(JSON.parse(theirs.body)).toMatchObject({ cutoffDay: 20 });
      const ours = await app.inject({
        method: 'GET',
        url: '/api/v1/payroll/months/2026-10',
        headers: ownerHeaders(),
      });
      expect(JSON.parse(ours.body)).toMatchObject({ cutoffDay: 22 });

      const badMonth = await app.inject({
        method: 'GET',
        url: '/api/v1/payroll/months/october',
        headers: ownerHeaders(),
      });
      expect(badMonth.statusCode).toBe(400);
      expect(badMonth.body).toContain('YYYY-MM');

      // An employee token is forbidden on the whole config surface.
      const employeeHeaders = () => ({
        authorization: `Bearer ${bearerFor(employeeA)}`,
      });
      const employee = await app.inject({
        method: 'GET',
        url: '/api/v1/payroll/calendar',
        headers: employeeHeaders(),
      });
      expect(employee.statusCode).toBe(403);
      const employeeMonths = await app.inject({
        method: 'GET',
        url: '/api/v1/payroll/months/2026-10',
        headers: employeeHeaders(),
      });
      expect(employeeMonths.statusCode).toBe(403);
      const employeeRules = await app.inject({
        method: 'PUT',
        url: '/api/v1/payroll/state-rules',
        headers: employeeHeaders(),
        payload: { notified: true },
      });
      expect(employeeRules.statusCode).toBe(403);
      expect(await stateRulesRowOf()).toMatchObject({ notified: false });
    },
  );

  // ------------------------------------------------------------- 23-5 legs
  // Deduction heads, the PF-covered switch, and the never-member exclusion
  // rule (CAP-6). The statutory MATH is pinned by the pure-module unit tests
  // (statutory.spec.ts quotes the fixture verbatim); these legs pin the
  // config surfaces and the DB rows.

  const headsUrl = '/api/v1/payroll/deduction-heads';

  /** The tenant's stored head rows, straight from the DB. */
  async function headRowsOf(): Promise<Array<Record<string, unknown>>> {
    const { rows } = await pool.query<Record<string, unknown>>(
      `select name, kind, amount, basis, effective_from::text as effective_from, active
         from public.payroll_deduction_heads
        where tenant_id = $1
        order by name, effective_from`,
      [tenant],
    );
    return rows;
  }

  maybeIt(
    '23-5 — the owner builds the fixture heads: flat PT ₹200 and an insurance 2.5% of gross',
    async () => {
      const pt = await app.inject({
        method: 'POST',
        url: headsUrl,
        headers: ownerHeaders(),
        payload: {
          name: 'Professional Tax',
          kind: 'flat',
          amount: '200',
          effectiveFrom: '2026-09-01',
        },
      });
      expect(pt.statusCode).toBe(201);
      expect(JSON.parse(pt.body)).toMatchObject({
        name: 'Professional Tax',
        kind: 'flat',
        amount: '200.00', // normalised to money text
        basis: null,
        active: true,
      });

      // Variant B: 2% of the post-LOP gross — the earned basis amount.
      const insurance = await app.inject({
        method: 'POST',
        url: headsUrl,
        headers: ownerHeaders(),
        payload: {
          name: 'Insurance',
          kind: 'percent',
          amount: '2.5',
          basis: 'gross',
          effectiveFrom: '2026-09-01',
        },
      });
      expect(insurance.statusCode).toBe(201);
      expect(JSON.parse(insurance.body)).toMatchObject({
        name: 'Insurance',
        kind: 'percent',
        amount: '2.50',
        basis: 'gross',
      });

      const rows = await headRowsOf();
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({
        name: 'Insurance',
        kind: 'percent',
        amount: '2.50',
        basis: 'gross',
        active: true,
      });
      expect(rows[1]).toMatchObject({
        name: 'Professional Tax',
        kind: 'flat',
        amount: '200.00',
        basis: null,
      });
    },
  );

  maybeIt(
    '23-5 — head shape mismatches are refused naming the rule, and nothing is written',
    async () => {
      const reject = async (payload: Record<string, unknown>, text: string) => {
        const res = await app.inject({
          method: 'POST',
          url: headsUrl,
          headers: ownerHeaders(),
          payload,
        });
        expect(res.statusCode).toBe(422);
        expect(res.body).toContain(text);
      };
      await reject(
        {
          name: 'Bad Pct',
          kind: 'percent',
          amount: '2.00',
          effectiveFrom: '2026-09-01',
        },
        'needs a basis',
      );
      await reject(
        {
          name: 'Bad Flat',
          kind: 'flat',
          amount: '200.00',
          basis: 'gross',
          effectiveFrom: '2026-09-01',
        },
        'only a percentage head carries a basis',
      );
      await reject(
        {
          name: 'Zero Pct',
          kind: 'percent',
          amount: '0',
          basis: 'basic',
          effectiveFrom: '2026-09-01',
        },
        'between 0 (exclusive)',
      );
      await reject(
        {
          name: 'Invented',
          kind: 'flat',
          amount: '200.00',
          effectiveFrom: '2026-02-30',
        },
        'effectiveFrom',
      );
      // Wire-shape refusals answer the pipe's 422 (the house pipe maps every
      // validation failure to 422): a wrongly-cased basis, a whitespace name.
      const badBasis = await app.inject({
        method: 'POST',
        url: headsUrl,
        headers: ownerHeaders(),
        payload: {
          name: 'Cased Basis',
          kind: 'percent',
          amount: '2.00',
          basis: 'Basic',
          effectiveFrom: '2026-09-01',
        },
      });
      expect(badBasis.statusCode).toBe(422);
      expect(badBasis.body).toContain('basis must be basic or gross');
      const blankName = await app.inject({
        method: 'POST',
        url: headsUrl,
        headers: ownerHeaders(),
        payload: {
          name: '   ',
          kind: 'flat',
          amount: '200.00',
          effectiveFrom: '2026-09-01',
        },
      });
      expect(blankName.statusCode).toBe(422);
      expect(blankName.body).toContain('name must not be empty');
      expect(await headRowsOf()).toHaveLength(2);
    },
  );

  maybeIt(
    '23-5 — a same-date head save replaces in place; an identical one writes nothing; deactivation retires',
    async () => {
      // Identical (after normalisation): "200" == "200.00" → no-op.
      const noop = await app.inject({
        method: 'POST',
        url: headsUrl,
        headers: ownerHeaders(),
        payload: {
          name: 'Professional Tax',
          kind: 'flat',
          amount: '200',
          effectiveFrom: '2026-09-01',
        },
      });
      expect(noop.statusCode).toBe(201);
      expect(await headRowsOf()).toHaveLength(2);

      // A changed same-date save replaces the row — never a second one.
      const replace = await app.inject({
        method: 'POST',
        url: headsUrl,
        headers: ownerHeaders(),
        payload: {
          name: 'Professional Tax',
          kind: 'flat',
          amount: '250.00',
          effectiveFrom: '2026-09-01',
        },
      });
      expect(replace.statusCode).toBe(201);
      let rows = await headRowsOf();
      expect(rows).toHaveLength(2);
      expect(rows[1]).toMatchObject({ amount: '250.00' });

      // The list endpoint answers the stored revisions, name-then-date
      // order, with the id the deactivate route needs.
      const listRes = await app.inject({
        method: 'GET',
        url: headsUrl,
        headers: ownerHeaders(),
      });
      expect(listRes.statusCode).toBe(200);
      const listed = JSON.parse(listRes.body) as Array<{
        id: string;
        name: string;
        amount: string;
        basis: string | null;
        active: boolean;
      }>;
      expect(listed.map((h) => [h.name, h.amount])).toEqual([
        ['Insurance', '2.50'],
        ['Professional Tax', '250.00'],
      ]);
      expect(listed[0]).toMatchObject({ basis: 'gross', active: true });
      expect(typeof listed[0].id).toBe('string');

      // Deactivate the insurance head through the API-visible id.
      const insuranceId = listed[0].id;
      const deactivate = await app.inject({
        method: 'PUT',
        url: `${headsUrl}/${insuranceId}/deactivate`,
        headers: ownerHeaders(),
        payload: { confirm: true },
      });
      expect(deactivate.statusCode).toBe(200);
      expect(JSON.parse(deactivate.body)).toMatchObject({
        name: 'Insurance',
        active: false,
      });
      rows = await headRowsOf();
      expect(rows[0]).toMatchObject({ name: 'Insurance', active: false });
      expect(rows[1]).toMatchObject({
        name: 'Professional Tax',
        amount: '250.00',
      });

      // Deactivating again (already retired) is a 404, and the audit trail
      // carries exactly the real mutations: 2 saves + 1 replacement + 1
      // retirement + the no-op wrote nothing.
      const again = await app.inject({
        method: 'PUT',
        url: `${headsUrl}/${insuranceId}/deactivate`,
        headers: ownerHeaders(),
        payload: { confirm: true },
      });
      expect(again.statusCode).toBe(404);
      const { rows: auditRows } = await pool.query<{ n: number }>(
        `select count(*)::int as n from public.audit_log
          where tenant_id = $1 and action in
            ('payroll.head_saved', 'payroll.head_deactivated')`,
        [tenant],
      );
      expect(auditRows[0].n).toBe(4);
    },
  );

  maybeIt(
    '23-5 — the PF switch persists effective-dated, and the never-member rule refuses ever-members',
    async () => {
      // Fixture: PF-covered ON from the first payroll month.
      const on = await app.inject({
        method: 'PUT',
        url: '/api/v1/payroll/pf-config',
        headers: ownerHeaders(),
        payload: { effectiveFrom: '2026-09-01', covered: true },
      });
      expect(on.statusCode).toBe(200);
      const onBody = JSON.parse(on.body) as {
        effectiveFrom: string;
        covered: boolean;
        updatedAt: string;
      };
      expect(onBody).toMatchObject({
        effectiveFrom: '2026-09-01',
        covered: true,
      });

      // Identical re-save: no second revision.
      const noop = await app.inject({
        method: 'PUT',
        url: '/api/v1/payroll/pf-config',
        headers: ownerHeaders(),
        payload: { effectiveFrom: '2026-09-01', covered: true },
      });
      expect(noop.statusCode).toBe(200);
      const { rows } = await pool.query<Record<string, unknown>>(
        `select effective_from::text as effective_from, covered
           from public.payroll_pf_config
          where tenant_id = $1`,
        [tenant],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        effective_from: '2026-09-01',
        covered: true,
      });

      // Employee A carries UAN 101234567890 (the Form V seed): exclusion
      // refused — an ever-member is covered at any wage.
      const everMember = await app.inject({
        method: 'PUT',
        url: `/api/v1/payroll/employees/${employeeA}/pf-exclusion`,
        headers: ownerHeaders(),
        payload: { excluded: true },
      });
      expect(everMember.statusCode).toBe(422);
      expect(everMember.body).toContain('never a member');

      // A never-member can be excluded; the row lands and reads back.
      const never = await app.inject({
        method: 'PUT',
        url: `/api/v1/payroll/employees/${memberE}/pf-exclusion`,
        headers: ownerHeaders(),
        payload: { excluded: true },
      });
      expect(never.statusCode).toBe(200);
      expect(JSON.parse(never.body)).toMatchObject({ excluded: true });
      const readBack = await app.inject({
        method: 'GET',
        url: `/api/v1/payroll/employees/${memberE}/pf-exclusion`,
        headers: ownerHeaders(),
      });
      expect(JSON.parse(readBack.body)).toMatchObject({ excluded: true });

      // Clearing it writes false; a no-row employee reads false + epoch.
      const clear = await app.inject({
        method: 'PUT',
        url: `/api/v1/payroll/employees/${memberE}/pf-exclusion`,
        headers: ownerHeaders(),
        payload: { excluded: false },
      });
      expect(clear.statusCode).toBe(200);
      expect(JSON.parse(clear.body)).toMatchObject({ excluded: false });

      const absent = await app.inject({
        method: 'GET',
        url: `/api/v1/payroll/employees/${memberD}/pf-exclusion`,
        headers: ownerHeaders(),
      });
      expect(JSON.parse(absent.body)).toMatchObject({
        excluded: false,
        updatedAt: '1970-01-01T00:00:00.000Z',
      });

      // The list endpoints answer what was stored, oldest first.
      const pfList = await app.inject({
        method: 'GET',
        url: '/api/v1/payroll/pf-config',
        headers: ownerHeaders(),
      });
      const pfRevisions = JSON.parse(pfList.body) as Array<{
        effectiveFrom: string;
        covered: boolean;
        updatedAt: string;
      }>;
      // The list answers exactly the revision the PUT returned.
      expect(pfRevisions).toEqual([
        {
          effectiveFrom: onBody.effectiveFrom,
          covered: onBody.covered,
          updatedAt: onBody.updatedAt,
        },
      ]);

      // The real audit trail: one switch save + one exclusion set + one
      // clear — the no-ops and refusals wrote nothing.
      const { rows: pfAudit } = await pool.query<{
        action: string;
        n: number;
      }>(
        `select action, count(*)::int as n from public.audit_log
          where tenant_id = $1 and action in
            ('payroll.pf_config_saved', 'payroll.pf_exclusion_set')
          group by action`,
        [tenant],
      );
      const auditByAction: Record<string, number> = {};
      for (const row of pfAudit) {
        auditByAction[row.action] = row.n;
      }
      expect(auditByAction['payroll.pf_config_saved']).toBe(1);
      expect(auditByAction['payroll.pf_exclusion_set']).toBe(2);

      // An unknown member is a 404; an employee token is 403.
      const unknown = await app.inject({
        method: 'PUT',
        url: '/api/v1/payroll/employees/99999999-9999-4999-8999-999999999999/pf-exclusion',
        headers: ownerHeaders(),
        payload: { excluded: true },
      });
      expect(unknown.statusCode).toBe(404);
      const forbidden = await app.inject({
        method: 'GET',
        url: '/api/v1/payroll/tds-config',
        headers: { authorization: `Bearer ${bearerFor(employeeA)}` },
      });
      expect(forbidden.statusCode).toBe(403);
    },
  );

  maybeIt(
    '23-5 — the TDS config read returns the exact FY 2026-27 constants',
    async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/payroll/tds-config',
        headers: ownerHeaders(),
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body) as {
        taxYear: string;
        regime: string;
        standardDeduction: string;
        slabs: Array<{ upto: number | null; ratePercent: number }>;
        rebate: { section: string; threshold: number; residentOnly: boolean };
        cessRatePercent: number;
      };
      expect(body).toMatchObject({
        taxYear: 'FY 2026-27',
        regime: 'new',
        standardDeduction: '75000.00',
        cessRatePercent: 4,
        rebate: { section: 's.157', threshold: 1200000, residentOnly: true },
      });
      expect(body.slabs.map((s) => s.ratePercent)).toEqual([
        0, 5, 10, 15, 20, 25, 30,
      ]);
      expect(body.slabs[6].upto).toBeNull();

      // Both non-admin tokens are 403 on every 23-5 WRITE route — dropping
      // @Can from any of them would leave the whole payroll config open.
      const { rows: activeBefore } = await pool.query<{ n: number }>(
        `select count(*)::int as n from public.payroll_deduction_heads
          where tenant_id = $1 and active = true`,
        [tenant],
      );
      const employeeHeaders = () => ({
        authorization: `Bearer ${bearerFor(employeeA)}`,
      });
      const staffHeaders = () => ({
        authorization: `Bearer ${bearerFor(platformAdmin)}`,
      });
      for (const headers of [employeeHeaders(), staffHeaders()]) {
        const head = await app.inject({
          method: 'POST',
          url: headsUrl,
          headers,
          payload: {
            name: 'Smuggled',
            kind: 'flat',
            amount: '1.00',
            effectiveFrom: '2026-09-01',
          },
        });
        expect(head.statusCode).toBe(403);
        const pf = await app.inject({
          method: 'PUT',
          url: '/api/v1/payroll/pf-config',
          headers,
          payload: { effectiveFrom: '2026-09-01', covered: false },
        });
        expect(pf.statusCode).toBe(403);
        const exclusion = await app.inject({
          method: 'PUT',
          url: `/api/v1/payroll/employees/${employeeA}/pf-exclusion`,
          headers,
          payload: { excluded: false },
        });
        expect(exclusion.statusCode).toBe(403);
        const headsList = await app.inject({
          method: 'GET',
          url: headsUrl,
          headers,
        });
        expect(headsList.statusCode).toBe(403);
        const pfList403 = await app.inject({
          method: 'GET',
          url: '/api/v1/payroll/pf-config',
          headers,
        });
        expect(pfList403.statusCode).toBe(403);
        const exclusionRead = await app.inject({
          method: 'GET',
          url: `/api/v1/payroll/employees/${employeeA}/pf-exclusion`,
          headers,
        });
        expect(exclusionRead.statusCode).toBe(403);
      }
      // The deactivate write route is inside the same permission: a
      // non-admin can neither retire a head nor read the config lists.
      const { rows: anyHead } = await pool.query<{ id: string }>(
        `select id from public.payroll_deduction_heads
          where tenant_id = $1 limit 1`,
        [tenant],
      );
      const staffDeactivate = await app.inject({
        method: 'PUT',
        url: `${headsUrl}/${anyHead[0].id}/deactivate`,
        headers: staffHeaders(),
        payload: { confirm: true },
      });
      expect(staffDeactivate.statusCode).toBe(403);
      const { rows: activeAfter } = await pool.query<{ n: number }>(
        `select count(*)::int as n from public.payroll_deduction_heads
          where tenant_id = $1 and active = true`,
        [tenant],
      );
      expect(activeAfter[0].n).toBe(activeBefore[0].n);
    },
  );

  // ------------------------------------------------------------- 23-6 legs
  // The monthly run engine (CAP-3/5) — the canonical fixture's money rows
  // verbatim. The seeding leg builds the attendance world (settings, office,
  // enrolments, punches) and the typed leaves; every run leg asserts payslip
  // snapshot rows straight from the DB.

  const runsUrl = '/api/v1/payroll/runs';

  /** A run view, polled to completion (the caller's bearer scopes it). */
  async function awaitRun(
    runId: string,
    headers: Record<string, string> = ownerHeaders(),
  ): Promise<{
    status: string;
    summary: Record<string, unknown> | null;
    errorMessage: string | null;
  }> {
    const deadline = Date.now() + 60_000;
    for (;;) {
      const res = await app.inject({
        method: 'GET',
        url: `${runsUrl}/${runId}`,
        headers,
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body) as {
        status: string;
        summary: Record<string, unknown> | null;
        errorMessage: string | null;
      };
      if (body.status === 'completed' || body.status === 'failed') return body;
      if (Date.now() > deadline) {
        throw new Error(`run ${runId} did not finish: ${body.status}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }

  /** The tenant's payslip row for one user and month, straight from the DB. */
  async function payslipOf(
    userId: string,
    period: string,
  ): Promise<Record<string, unknown>> {
    const { rows } = await pool.query<Record<string, unknown>>(
      `select p.*, p.payable_days::text as payable_days,
              p.lop_days::text as lop_days, p.paid_days::text as paid_days,
              p.gross_earnings::text as gross_earnings,
              p.pf_employee::text as pf_employee, p.pf_employer::text as pf_employer,
              p.tds::text as tds, p.other_deductions::text as other_deductions,
              p.total_deductions::text as total_deductions,
              p.net_wages::text as net_wages
         from public.payroll_payslips p
         join public.memberships m on m.id = p.membership_id
        where p.tenant_id = $1 and p.salary_period = $2 and m.user_id = $3`,
      [tenant, period, userId],
    );
    if (!rows[0]) {
      throw new Error(`payslip missing for ${userId} in ${period}`);
    }
    return rows[0];
  }

  async function payslipCount(
    period: string,
    tenantId = tenant,
  ): Promise<number> {
    const { rows } = await pool.query<{ n: number }>(
      `select count(*)::int as n from public.payroll_payslips
        where tenant_id = $1 and salary_period = $2`,
      [tenantId, period],
    );
    return rows[0].n;
  }

  /** Punches: one full-day record per date (IST timestamps). */
  async function seedPunches(
    employeeId: string,
    dates: string[],
    opts: { missingCheckoutOn?: string } = {},
  ): Promise<void> {
    const officeId = (
      await pool.query<{ id: string }>(
        `select id from public.attendance_offices where tenant_id = $1 limit 1`,
        [tenant],
      )
    ).rows[0].id;
    for (const date of dates) {
      const missing = opts.missingCheckoutOn === date;
      // The record's attempt ids carry an FK to attendance_attempts — seed
      // the accepted attempt row first, then the record that cites it.
      const attemptId = randomUUID();
      must(
        await admin.from('attendance_attempts').insert({
          id: attemptId,
          tenant_id: tenant,
          employee_id: employeeId,
          request_id: randomUUID(),
          kind: 'check_in',
          outcome: 'ok',
          latitude: 12.9716,
          longitude: 77.5946,
          accuracy_m: 8,
          distance_m: 12,
          radius_m: 200,
          mocked: false,
          attempted_at: `${date}T09:30:00+05:30`,
        }),
      );
      let checkoutAttemptId: string | null = null;
      if (!missing) {
        checkoutAttemptId = randomUUID();
        must(
          await admin.from('attendance_attempts').insert({
            id: checkoutAttemptId,
            tenant_id: tenant,
            employee_id: employeeId,
            request_id: randomUUID(),
            kind: 'check_out',
            outcome: 'ok',
            latitude: 12.9716,
            longitude: 77.5946,
            accuracy_m: 8,
            distance_m: 14,
            radius_m: 200,
            mocked: false,
            attempted_at: `${date}T18:30:00+05:30`,
          }),
        );
      }
      must(
        await admin.from('attendance_records').insert({
          tenant_id: tenant,
          employee_id: employeeId,
          work_date: date,
          office_id: officeId,
          radius_m: 200,
          checkin_at: `${date}T09:30:00+05:30`,
          checkin_attempt_id: attemptId,
          checkin_lat: 12.9716,
          checkin_lng: 77.5946,
          checkin_accuracy_m: 8,
          checkin_distance_m: 12,
          checkin_mocked: false,
          checkout_at: missing ? null : `${date}T18:30:00+05:30`,
          checkout_attempt_id: checkoutAttemptId,
          checkout_lat: missing ? null : 12.9716,
          checkout_lng: missing ? null : 77.5946,
          checkout_accuracy_m: missing ? null : 8,
          checkout_distance_m: missing ? null : 14,
          checkout_mocked: missing ? null : false,
        }),
      );
    }
  }

  async function seedStructureFor(
    userId: string,
    basicAmount = '20000.00',
    effectiveFrom = '2026-09-01',
  ): Promise<void> {
    const res = await app.inject({
      method: 'PUT',
      url: `/api/v1/members/${userId}/salary-structures`,
      headers: ownerHeaders(),
      payload: {
        effectiveFrom,
        lines: [
          { componentId: basicComp.id, amount: basicAmount },
          {
            componentId: hraComp.id,
            formula: {
              kind: 'percent-of',
              percent: 40,
              of: { kind: 'component', componentId: basicComp.id },
            },
          },
        ],
      },
    });
    if (res.statusCode !== 200) {
      throw new Error(`structure save failed: ${res.statusCode} ${res.body}`);
    }
  }

  maybeIt(
    '23-6 — the fixture world: variant memberships, the attendance grid, and the typed leaves',
    async () => {
      // The 23-4 leg left the calendar at fixed-30/cut-off 22 for October;
      // the fixture base runs on fixed-26/cut-off 25.
      const calendar = await app.inject({
        method: 'PUT',
        url: '/api/v1/payroll/calendar',
        headers: ownerHeaders(),
        payload: {
          effectiveFrom: '2026-10-01',
          divisorConvention: 'fixed-26',
          cutoffDay: 25,
          payDate: 1,
        },
      });
      expect(calendar.statusCode).toBe(200);

      // Variant B is 2% of the earned gross (the 23-5 leg saved 2.5) — the
      // same-date replace re-prices it so D's totals are the fixture's.
      // The BASE variant runs with PT only ("no other heads"), so the head
      // is retired right after re-pricing; the D leg re-enacts it (an
      // identical re-save of a retired revision).
      const reprice = await app.inject({
        method: 'POST',
        url: headsUrl,
        headers: ownerHeaders(),
        payload: {
          name: 'Insurance',
          kind: 'percent',
          amount: '2',
          basis: 'gross',
          effectiveFrom: '2026-09-01',
        },
      });
      expect(reprice.statusCode).toBe(201);
      const { rows: insuranceId } = await pool.query<{ id: string }>(
        `select id from public.payroll_deduction_heads
          where tenant_id = $1 and name = 'Insurance' limit 1`,
        [tenant],
      );
      const retire = await app.inject({
        method: 'PUT',
        url: `${headsUrl}/${insuranceId[0].id}/deactivate`,
        headers: ownerHeaders(),
        payload: { confirm: true },
      });
      expect(retire.statusCode).toBe(200);

      // Variant memberships (active, employee role) with the fixture's
      // employment windows.
      const variants: Array<{
        id: string;
        code: string;
        join: string;
        exit?: string;
      }> = [
        { id: empB, code: 'EMP-010', join: '2026-10-20' },
        { id: empC2, code: 'EMP-011', join: '2026-09-01', exit: '2026-10-10' },
        { id: empE, code: 'EMP-012', join: '2026-10-02' },
        { id: empI, code: 'EMP-013', join: '2026-10-03' },
        { id: empNoPan, code: 'EMP-014', join: '2026-09-01' },
        { id: empSkip, code: 'EMP-015', join: '2026-09-01' },
      ];
      must(
        await admin.from('memberships').insert(
          variants.map((v) => ({
            user_id: v.id,
            tenant_id: tenant,
            role: 'employee',
            status: 'active',
            employee_code: v.code,
            join_date: v.join,
            exit_date: v.exit ?? null,
          })),
        ),
      );
      // The owner and the removed member carry structures: the population
      // excludes both (fixture G). memberE joins the population with no
      // structure (the not_configured skip); memberD has no join date (the
      // missing_join_date skip).
      must(
        await admin
          .from('memberships')
          .update({ employee_code: 'EMP-002' })
          .eq('user_id', owner)
          .eq('tenant_id', tenant),
      );
      // The 23-1 legs may already have created these memberships — seed
      // only the missing ones (the active-day unique would refuse a twin).
      const { rows: existingMembers } = await pool.query<{ user_id: string }>(
        `select user_id::text as user_id from public.memberships
          where tenant_id = $1 and user_id = any($2::uuid[])`,
        [tenant, [memberE, memberD]],
      );
      const present = new Set(existingMembers.map((r) => r.user_id));
      const missing: Array<{
        user_id: string;
        tenant_id: string;
        role: string;
        status: string;
        employee_code: string;
      }> = [];
      if (!present.has(memberE)) {
        missing.push({
          user_id: memberE,
          tenant_id: tenant,
          role: 'employee',
          status: 'active',
          employee_code: 'EMP-016',
        });
      }
      if (!present.has(memberD)) {
        missing.push({
          user_id: memberD,
          tenant_id: tenant,
          role: 'employee',
          status: 'active',
          employee_code: 'EMP-017',
        });
      }
      if (missing.length > 0) {
        must(await admin.from('memberships').insert(missing));
      }
      // memberD keeps NO join date: the missing_join_date skip (never a
      // null-prorated payslip). memberE (above) is the not_configured case.
      // memberE becomes the not_configured case: an active employee with a
      // join date and no structure. memberD keeps NO join date (cleared — a
      // 23-1 leg may have set one): the missing_join_date skip, never a
      // null-prorated payslip.
      must(
        await admin
          .from('memberships')
          .update({ status: 'active', join_date: '2026-09-01' })
          .eq('user_id', memberE)
          .eq('tenant_id', tenant),
      );
      must(
        await admin
          .from('memberships')
          .update({ status: 'active', join_date: null })
          .eq('user_id', memberD)
          .eq('tenant_id', tenant),
      );

      // Structures for every variant but empSkip (the not_configured /
      // never_enrolled split) and memberE (not_configured).
      for (const v of variants) {
        await seedStructureFor(v.id);
      }
      await seedStructureFor(owner);
      const c2Structure = await app.inject({
        method: 'PUT',
        url: `/api/v1/members/${memberC}/salary-structures`,
        headers: ownerHeaders(),
        payload: {
          effectiveFrom: '2026-09-01',
          lines: [{ componentId: basicComp.id, amount: '20000.00' }],
        },
      });
      expect(c2Structure.statusCode).toBe(200);

      // The attendance world: settings, one office, enrolments covering
      // Sep 2026 → Mar 2027 for every running employee (NOT empSkip).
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
            name: 'Journey Office',
            latitude: 12.9716,
            longitude: 77.5946,
            radius_m: 200,
          })
          .select('id')
          .single<{ id: string }>(),
      );
      const runEmployees = [employeeA, empB, empC2, empE, empI, empNoPan];
      for (const employeeId of runEmployees) {
        // The enrolment and its office assignment are mutually checking
        // constraints — both land inside ONE transaction (the 23-1 backfill
        // leg's transaction idiom).
        const client = await pool.connect();
        try {
          await client.query('begin');
          await client.query(
            `insert into public.attendance_enrolments
               (tenant_id, employee_id, valid, enabled_at)
             values ($1::uuid, $2::uuid, '[2026-09-01,2027-04-01)'::daterange,
                     '2026-09-01T00:00:00+05:30'::timestamptz)`,
            [tenant, employeeId],
          );
          await client.query(
            `insert into public.attendance_office_assignments
               (tenant_id, employee_id, office_id, valid)
             values ($1::uuid, $2::uuid, $3::uuid, '[2026-09-01,2027-04-01)'::daterange)`,
            [tenant, employeeId, office.id],
          );
          await client.query('commit');
        } catch (e) {
          await client.query('rollback').catch(() => undefined);
          throw e;
        } finally {
          client.release();
        }
      }

      // The fixture's Sundays are weekly off (Oct 4, 11, 18, 25; Sep's
      // Sundays too) — without the defaults every unpunched Sunday grades
      // absent and LOPs.
      must(
        await admin.from('attendance_weekly_off_defaults').insert({
          tenant_id: tenant,
          valid: '[2026-09-01,2027-04-01)' as never,
          days: [7], // Sunday = 7 in the ISO 1-7 convention
        }),
      );

      // The fixture base runs with PT ₹200 — the 23-5 leg left a 250
      // replacement in place; the same-date save restores it.
      const ptRestore = await app.inject({
        method: 'POST',
        url: headsUrl,
        headers: ownerHeaders(),
        payload: {
          name: 'Professional Tax',
          kind: 'flat',
          amount: '200',
          effectiveFrom: '2026-09-01',
        },
      });
      expect(ptRestore.statusCode).toBe(201);

      // Punches on the working days of each kept window (Sundays and the
      // leave days carry no record; I's Oct 20 stays unpunched = absent).
      await seedPunches(employeeA, [
        '2026-09-01',
        '2026-09-02',
        '2026-09-03',
        '2026-09-04',
        '2026-09-05',
        '2026-09-07',
        '2026-09-08',
        '2026-09-09',
        '2026-09-10',
        '2026-09-11',
        '2026-09-12',
        '2026-09-14',
        '2026-09-15',
        '2026-09-16',
        '2026-09-17',
        '2026-09-18',
        '2026-09-19',
        '2026-09-21',
        '2026-09-22',
        '2026-09-23',
        '2026-09-24',
        '2026-09-25',
        // Sep 26–30 are October-owned prior-period days — unpunched, they
        // would grade absent and LOP.
        '2026-09-26',
        '2026-09-28',
        '2026-09-29',
        '2026-09-30',
        '2026-10-01',
        '2026-10-02',
        '2026-10-03',
        '2026-10-05',
        '2026-10-08',
        '2026-10-09',
        '2026-10-10',
        '2026-10-16',
        '2026-10-17',
        '2026-10-19',
        '2026-10-20',
        '2026-10-21',
        '2026-10-22',
        '2026-10-23',
        '2026-10-24',
        '2026-10-26',
        '2026-10-27',
        '2026-10-28',
        '2026-10-29',
        '2026-10-30',
        '2026-10-31',
      ]);
      await seedPunches(empB, [
        '2026-10-20',
        '2026-10-21',
        '2026-10-22',
        '2026-10-23',
        '2026-10-24',
        '2026-10-26',
        '2026-10-27',
        '2026-10-28',
        '2026-10-29',
        '2026-10-30',
        '2026-10-31',
      ]);
      await seedPunches(empC2, [
        '2026-09-01',
        '2026-09-02',
        '2026-09-03',
        '2026-09-04',
        '2026-09-05',
        '2026-09-07',
        '2026-09-08',
        '2026-09-09',
        '2026-09-10',
        '2026-09-11',
        '2026-09-12',
        '2026-09-14',
        '2026-09-15',
        '2026-09-16',
        '2026-09-17',
        '2026-09-18',
        '2026-09-19',
        '2026-09-21',
        '2026-09-22',
        '2026-09-23',
        '2026-09-24',
        '2026-09-25',
        '2026-09-26',
        '2026-09-28',
        '2026-09-29',
        '2026-09-30',
        '2026-10-01',
        '2026-10-02',
        '2026-10-03',
        '2026-10-05',
        '2026-10-06',
        '2026-10-07',
        '2026-10-08',
        '2026-10-09',
        '2026-10-10',
      ]);
      await seedPunches(empE, [
        '2026-10-02',
        '2026-10-03',
        '2026-10-06',
        '2026-10-07',
        '2026-10-08',
        '2026-10-09',
        '2026-10-10',
        '2026-10-12',
        '2026-10-13',
        '2026-10-14',
        '2026-10-15',
        '2026-10-16',
        '2026-10-17',
        '2026-10-19',
        '2026-10-20',
        '2026-10-21',
        '2026-10-22',
        '2026-10-23',
        '2026-10-24',
        '2026-10-26',
        '2026-10-27',
      ]);
      await seedPunches(empI, [
        '2026-10-03',
        '2026-10-05',
        '2026-10-06',
        '2026-10-07',
        '2026-10-08',
        '2026-10-09',
        '2026-10-12',
        '2026-10-13',
        '2026-10-14',
        '2026-10-15',
        '2026-10-16',
        '2026-10-17',
        '2026-10-19',
        '2026-10-21',
        '2026-10-22',
        '2026-10-23',
        '2026-10-24',
        '2026-10-27',
        '2026-10-28',
      ]);
      // The no-PAN employee also carries a checkout_missing day (Oct 16).
      await seedPunches(
        empNoPan,
        [
          '2026-09-01',
          '2026-09-02',
          '2026-09-03',
          '2026-09-04',
          '2026-09-05',
          '2026-09-07',
          '2026-09-08',
          '2026-09-09',
          '2026-09-10',
          '2026-09-11',
          '2026-09-12',
          '2026-09-14',
          '2026-09-15',
          '2026-09-16',
          '2026-09-17',
          '2026-09-18',
          '2026-09-19',
          '2026-09-21',
          '2026-09-22',
          '2026-09-23',
          '2026-09-24',
          '2026-09-25',
          '2026-09-26',
          '2026-09-28',
          '2026-09-29',
          '2026-09-30',
          '2026-10-01',
          '2026-10-02',
          '2026-10-03',
          '2026-10-05',
          '2026-10-06',
          '2026-10-07',
          '2026-10-08',
          '2026-10-09',
          '2026-10-10',
          '2026-10-12',
          '2026-10-13',
          '2026-10-14',
          '2026-10-15',
          '2026-10-16',
          '2026-10-17',
          '2026-10-19',
          '2026-10-20',
          '2026-10-21',
          '2026-10-22',
          '2026-10-23',
          '2026-10-24',
          '2026-10-26',
          '2026-10-27',
          '2026-10-28',
          '2026-10-29',
          '2026-10-30',
          '2026-10-31',
        ],
        { missingCheckoutOn: '2026-10-16' },
      );

      // A paid type for the fixture's paid leaves: the fixed catalog's
      // Bereavement — shipped paid and never flipped by the journey.
      const paidTypeId = (await leaveTypeRowByCode('bereavement'))[
        'id'
      ] as string;

      // The 23-2 legs already seeded Oct 6–7 (approved, typed earned-as-
      // unpaid) — retype that request to the paid type instead of
      // reseeding (the active-day unique would refuse a second request).
      const { rows: casualPair } = await pool.query<{ id: string }>(
        `select r.id::text as id
           from public.leave_requests r
           join public.leave_request_days d on d.leave_request_id = r.id
          where r.tenant_id = $1 and d.employee_id = $2
            and d.leave_date = '2026-10-06' limit 1`,
        [tenant, employeeA],
      );
      const retype = await app.inject({
        method: 'PATCH',
        url: `/api/v1/attendance/leave/${casualPair[0].id}/type`,
        headers: ownerHeaders(),
        payload: { leaveTypeId: paidTypeId },
      });
      expect(retype.statusCode).toBe(200);
      await seedLeaveRequest({
        dates: ['2026-10-12'],
        state: 'approved',
        leaveTypeId: unpaidLeave.id,
        part: 'second_half',
      }); // unpaid half
      await seedLeaveRequest({
        dates: ['2026-10-05'],
        state: 'approved',
        leaveTypeId: unpaidLeave.id,
        employeeId: empE,
      });
      await seedLeaveRequest({
        dates: ['2026-10-10'],
        state: 'approved',
        leaveTypeId: paidTypeId,
        employeeId: empI,
        part: 'second_half',
      }); // paid half
      await seedLeaveRequest({
        dates: ['2026-10-01', '2026-10-02'],
        state: 'approved',
        leaveTypeId: unpaidLeave.id,
        employeeId: empI,
      }); // before the join — never LOPs

      // A's unpaid set, as the run will read it: Oct 12 (half), 13–15.
      const { rows: unpaidDates } = await pool.query<{ leave_date: string }>(
        `select d.leave_date::text as leave_date
           from public.leave_request_days d
           join public.leave_requests r on r.id = d.leave_request_id
           join public.leave_types t on t.id = r.leave_type_id
          where r.tenant_id = $1 and d.employee_id = $2
            and d.state = 'approved' and t.paid = false
          order by d.leave_date`,
        [tenant, employeeA],
      );
      expect(unpaidDates.map((r) => r.leave_date)).toEqual([
        '2026-10-12',
        '2026-10-13',
        '2026-10-14',
        '2026-10-15',
      ]);
    },
  );

  maybeIt(
    '23-6 — September runs on the ₹15,000 ceiling (PF 1,800.00)',
    async () => {
      const res = await app.inject({
        method: 'POST',
        url: runsUrl,
        headers: ownerHeaders(),
        payload: { month: '2026-09' },
      });
      expect(res.statusCode).toBe(202);
      const queued = JSON.parse(res.body) as { id: string; status: string };
      expect(queued.status).toBe('queued');
      const done = await awaitRun(queued.id);
      expect(done.status).toBe('completed');

      const slip = await payslipOf(employeeA, '2026-09');
      expect(slip['pf_employee']).toBe('1800.00');
      expect(slip['pf_employer']).toBe('1800.00');
      // The ceiling binds: 12% × min(earned basic, 15,000) = 1,800.00.
      expect(slip['divisor_convention']).toBe('fixed-26');
      expect(slip['cutoff_day']).toBe(25);
      expect(slip['slip_number']).toBe('PS-2026-09-0001');
    },
  );

  maybeIt(
    '23-6 — October: the base row and every variant, straight from the fixture',
    async () => {
      const res = await app.inject({
        method: 'POST',
        url: runsUrl,
        headers: ownerHeaders(),
        payload: { month: '2026-10' },
      });
      expect(res.statusCode).toBe(202);
      const queued = JSON.parse(res.body) as { id: string };
      const done = await awaitRun(queued.id);
      expect(done.status).toBe('completed');

      // The base row (employee A).
      const base = await payslipOf(employeeA, '2026-10');
      expect(base).toMatchObject({
        payable_days: '26.00',
        lop_days: '3.50',
        paid_days: '22.50',
        gross_earnings: '24230.77',
        pf_employee: '2076.92',
        pf_employer: '2076.92',
        tds: '0.00',
        other_deductions: '200.00',
        total_deductions: '2276.92',
        net_wages: '21953.85',
      });
      expect(base['slip_number']).toBe('PS-2026-10-0001');
      expect(base['pan']).toBe('ABCPE1234F');
      expect(base['uan_number']).toBe('101234567890');
      expect(base['employee_code']).toBe('EMP-001');
      expect(base['divisor_convention']).toBe('fixed-26');
      const earningLines = base['earning_lines'] as Array<{
        name: string;
        amount: string;
      }>;
      expect(earningLines).toEqual([
        { name: 'Basic', amount: '17307.69' },
        { name: 'House Rent', amount: '6923.08' },
      ]);

      // Variant C: the Oct-20 joiner — 12 payable days, no leaves.
      const c = await payslipOf(empB, '2026-10');
      expect(c).toMatchObject({
        payable_days: '12.00',
        lop_days: '0.00',
        paid_days: '12.00',
        gross_earnings: '12923.08',
        pf_employee: '1107.69',
        net_wages: '11615.39',
      });

      // Variant C2: the Oct-10 leaver — 10 payable days, still in the run.
      const c2 = await payslipOf(empC2, '2026-10');
      expect(c2).toMatchObject({
        payable_days: '10.00',
        gross_earnings: '10769.23',
        pf_employee: '923.08',
        net_wages: '9646.15',
      });

      // Variant E: the Oct-2 joiner with one unpaid LOP day.
      const e = await payslipOf(empE, '2026-10');
      expect(e).toMatchObject({
        payable_days: '26.00',
        lop_days: '1.00',
        paid_days: '25.00',
        gross_earnings: '26923.08',
        pf_employee: '2307.69',
        net_wages: '24415.39',
      });

      // Variant I: the absent day is the only LOP; the pre-join leave and
      // the paid half are not.
      const i = await payslipOf(empI, '2026-10');
      expect(i).toMatchObject({
        payable_days: '26.00',
        lop_days: '1.00',
        paid_days: '25.00',
        gross_earnings: '26923.08',
        pf_employee: '2307.69',
        net_wages: '24415.39',
      });

      // The no-PAN employee: blank PAN, the warning carried; the
      // checkout_missing day paid and flagged.
      const noPan = await payslipOf(empNoPan, '2026-10');
      expect(noPan['pan']).toBeNull();
      const noPanWarnings = noPan['warnings'] as string[];
      expect(noPanWarnings.join(' ')).toContain('checkout_missing');

      // The skips and exclusions: memberE not configured, empSkip never
      // enrolled, the owner and the removed member absent from the run.
      const summary = (done.summary ?? {}) as {
        skips: Array<{ employee: string; reason: string }>;
        employees: number;
        payslips: number;
        warnings: string[];
      };
      const reasons = Object.fromEntries(
        summary.skips.map((s) => [s.employee, s.reason]),
      );
      expect(Object.values(reasons)).toContain('not_configured');
      expect(Object.values(reasons)).toContain('never_enrolled');
      expect(Object.values(reasons)).toContain('missing_join_date');
      void reasons;
      expect(summary.employees).toBe(9);
      expect(summary.payslips).toBe(6);
      expect(await payslipCount('2026-10')).toBe(6);
      expect(summary.warnings.join(' ')).toContain('no PAN');
      expect(
        await pool.query(
          `select 1 from public.payroll_payslips p
             join public.memberships m on m.id = p.membership_id
            where p.tenant_id = $1 and (m.user_id = $2 or m.user_id = $3)`,
          [tenant, owner, memberC],
        ),
      ).toMatchObject({ rowCount: 0 });

      // The TDS basis was the earning-line sum: A's structure × 6 months −
      // 75,000 = 1,21,000 → below ₹4 lakh → 0.00 (the fixture's TDS row).
      expect(base['tds']).toBe('0.00');
    },
  );

  maybeIt(
    '23-6 — variant D: the TDS override, the 50% clamp, and the recovery line',
    async () => {
      const ack = await app.inject({
        method: 'PUT',
        url: `/api/v1/payroll/employees/${employeeA}/run-override`,
        headers: ownerHeaders(),
        payload: {
          month: '2026-10',
          field: 'tds',
          amount: '12000.00',
          acknowledgedLiability: true,
        },
      });
      expect(ack.statusCode).toBe(200);
      expect(JSON.parse(ack.body)).toMatchObject({ amount: '12000.00' });

      // The acknowledgment is not optional.
      const unacked = await app.inject({
        method: 'PUT',
        url: `/api/v1/payroll/employees/${empB}/run-override`,
        headers: ownerHeaders(),
        payload: {
          month: '2026-10',
          field: 'pf_employee',
          amount: '100.00',
          acknowledgedLiability: false,
        },
      });
      expect(unacked.statusCode).toBe(422);
      expect(unacked.body).toContain('employer-liability');

      // The D variant ADDS the insurance head: the identical re-save
      // re-enacts the retired revision.
      const reenact = await app.inject({
        method: 'POST',
        url: headsUrl,
        headers: ownerHeaders(),
        payload: {
          name: 'Insurance',
          kind: 'percent',
          amount: '2',
          basis: 'gross',
          effectiveFrom: '2026-09-01',
        },
      });
      expect(reenact.statusCode).toBe(201);

      const res = await app.inject({
        method: 'POST',
        url: runsUrl,
        headers: ownerHeaders(),
        payload: { month: '2026-10' },
      });
      expect(res.statusCode).toBe(202);
      const queued = JSON.parse(res.body) as { id: string };
      const done = await awaitRun(queued.id);
      expect(done.status).toBe('completed');

      const d = await payslipOf(employeeA, '2026-10');
      // The override is ₹12,000 but the 50% cap clamps the DEDUCTED tds to
      // 9,848.88 — the snapshot's statutory column reads the clamped line
      // so the row, its lines and its totals can never disagree.
      expect(d).toMatchObject({
        tds: '9848.88',
        total_deductions: '12115.39',
        net_wages: '12115.38',
      });
      // The unabsorbable excess is a recovery line on the next run — and
      // the run summary carries it.
      const { rows: recovery } = await pool.query<{
        outstanding_amount: string;
      }>(
        `select outstanding_amount::text as outstanding_amount
           from public.payroll_recovery_lines
          where tenant_id = $1 and month_raised = '2026-10'`,
        [tenant],
      );
      expect(recovery).toHaveLength(1);
      expect(recovery[0]['outstanding_amount']).toBe('2646.15');
      expect((done.summary ?? {})['warnings']).toEqual(
        expect.arrayContaining([expect.stringContaining('2646.15')]),
      );
    },
  );

  maybeIt(
    '23-6 — the re-run that lifts the breach extinguishes its own untouched recovery (23-9 semantics)',
    async () => {
      const lift = await app.inject({
        method: 'PUT',
        url: `/api/v1/payroll/employees/${employeeA}/run-override`,
        headers: ownerHeaders(),
        payload: {
          month: '2026-10',
          field: 'tds',
          amount: '0.00',
          acknowledgedLiability: true,
        },
      });
      expect(lift.statusCode).toBe(200);

      const res = await app.inject({
        method: 'POST',
        url: runsUrl,
        headers: ownerHeaders(),
        payload: { month: '2026-10' },
      });
      expect(res.statusCode).toBe(202);
      const queued = JSON.parse(res.body) as { id: string };
      const lifted = await awaitRun(queued.id);
      expect(lifted['status']).toBe('completed');

      const a = await payslipOf(employeeA, '2026-10');
      const deductionLines = a['deduction_lines'] as Array<{
        source: string;
        amount: string;
      }>;
      // 23-9: month M's run is absorbable only by a LATER month — October's
      // re-run neither absorbs its own excess nor keeps it once the breach
      // is gone: the untouched raised row is deleted, nothing re-raised.
      // Deductions: PF 2,076.92 + TDS 0 + insurance 484.62 + PT 200
      // = 2,761.54 → net 21,469.23, no recovery line.
      expect(deductionLines).toEqual([
        { source: 'pf_employee', amount: '2076.92' },
        { source: 'tds', amount: '0.00' },
        { source: 'head:Insurance', amount: '484.62' },
        { source: 'head:Professional Tax', amount: '200.00' },
      ]);
      expect(a).toMatchObject({
        total_deductions: '2761.54',
        net_wages: '21469.23',
      });
      const { rows: recovery } = await pool.query<{ n: number }>(
        `select count(*)::int as n from public.payroll_recovery_lines
          where tenant_id = $1 and month_raised = '2026-10'`,
        [tenant],
      );
      expect(recovery[0]['n']).toBe(0);

      // The fixture's November row carries PT only — retire the head again
      // (the November leg runs with PF + PT, no insurance).
      const { rows: insuranceRow } = await pool.query<{ id: string }>(
        `select id from public.payroll_deduction_heads
          where tenant_id = $1 and name = 'Insurance' limit 1`,
        [tenant],
      );
      const retire2 = await app.inject({
        method: 'PUT',
        url: `${headsUrl}/${insuranceRow[0].id}/deactivate`,
        headers: ownerHeaders(),
        payload: { confirm: true },
      });
      expect(retire2.statusCode).toBe(200);
    },
  );

  maybeIt(
    '23-6 — November: the structure revision and the prior-period leave (fixture G/F)',
    async () => {
      // The F revision: effective 2026-11-01 — basic 22,000, HRA 8,800.
      const revision = await app.inject({
        method: 'PUT',
        url: `/api/v1/members/${employeeA}/salary-structures`,
        headers: ownerHeaders(),
        payload: {
          effectiveFrom: '2026-11-01',
          lines: [
            { componentId: basicComp.id, amount: '22000.00' },
            {
              componentId: hraComp.id,
              formula: {
                kind: 'percent-of',
                percent: 40,
                of: { kind: 'component', componentId: basicComp.id },
              },
            },
          ],
        },
      });
      if (revision.statusCode !== 200) {
        throw new Error(
          `revision failed: ${revision.statusCode} ${revision.body}`,
        );
      }

      // The pre-cut-off gate: November is the current month and today is
      // before its resolved cut-off (25) — the run refuses in plain English.
      const early = await app.inject({
        method: 'POST',
        url: runsUrl,
        headers: ownerHeaders(),
        payload: { month: '2026-11' },
      });
      expect(early.statusCode).toBe(422);
      expect(early.body).toContain('opens on day 25');

      // A November-dated calendar row moves the cut-off to the 15th — the
      // month-start-resolved gate re-reads it and the run opens today.
      const novCalendar = await app.inject({
        method: 'PUT',
        url: '/api/v1/payroll/calendar',
        headers: ownerHeaders(),
        payload: {
          effectiveFrom: '2026-11-01',
          divisorConvention: 'fixed-26',
          cutoffDay: 15,
          payDate: 1,
        },
      });
      expect(novCalendar.statusCode).toBe(200);

      // G's Oct-27 leave is seeded AFTER October ran: it belongs to
      // November's run as a prior-period day — October stays unchanged.
      // November's own owned days need their punches too.
      await seedPunches(employeeA, [
        '2026-11-02',
        '2026-11-03',
        '2026-11-04',
        '2026-11-05',
        '2026-11-06',
        '2026-11-07',
        '2026-11-09',
        '2026-11-10',
        '2026-11-11',
        '2026-11-12',
        '2026-11-13',
        '2026-11-14',
        '2026-11-16',
        '2026-11-17',
        '2026-11-18',
        '2026-11-19',
        '2026-11-20',
        '2026-11-21',
        '2026-11-23',
        '2026-11-24',
        '2026-11-25',
      ]);
      await seedLeaveRequest({
        dates: ['2026-10-27'],
        state: 'approved',
        leaveTypeId: unpaidLeave.id,
      });

      const res = await app.inject({
        method: 'POST',
        url: runsUrl,
        headers: ownerHeaders(),
        payload: { month: '2026-11' },
      });
      expect(res.statusCode).toBe(202);
      const queued = JSON.parse(res.body) as { id: string };
      const novRun = await awaitRun(queued.id);
      expect(novRun['status']).toBe('completed');

      const nov = await payslipOf(employeeA, '2026-11');
      // NOTE: 29,615.39 is the SUM OF THE ROUNDED EARNING LINES (the spec's
      // rounding-once-per-line); the fixture's 29,615.38 shorthand rounds
      // the structure total once. One paise — flagged for the owner's
      // done_checkpoint adjudication.
      expect(nov).toMatchObject({
        payable_days: '26.00',
        lop_days: '1.00',
        paid_days: '25.00',
        gross_earnings: '29615.39',
        pf_employee: '2538.46',
        tds: '0.00',
        net_wages: '26876.93',
      });
      const earningLines = nov['earning_lines'] as Array<{
        name: string;
        amount: string;
      }>;
      expect(earningLines[0]).toEqual({ name: 'Basic', amount: '21153.85' });

      // October's payslips are untouched by November's run — at the
      // extinguished state the 23-9 rewrite pinned (no override, no
      // insurance, no recovery row left).
      const oct = await payslipOf(employeeA, '2026-10');
      expect(oct).toMatchObject({ net_wages: '21469.23' });
    },
  );

  maybeIt(
    '23-6 — the owner-corrected half-day costs exactly half the daily wage',
    async () => {
      must(
        await admin.from('attendance_day_overrides').insert({
          tenant_id: tenant,
          employee_id: employeeA,
          work_date: '2026-10-21',
          status: 'half_day',
          created_by: owner,
        }),
      );
      const res = await app.inject({
        method: 'POST',
        url: runsUrl,
        headers: ownerHeaders(),
        payload: { month: '2026-10' },
      });
      expect(res.statusCode).toBe(202);
      const queued = JSON.parse(res.body) as { id: string };
      const done = await awaitRun(queued.id);
      expect(done['status']).toBe('completed');

      const a = await payslipOf(employeeA, '2026-10');
      // LOP 4.0 (3.5 + the corrected half) → earnings 23,692.31; the
      // half-day LOP deduction = 538.46 = exactly half the daily wage.
      expect(a).toMatchObject({
        lop_days: '4.00',
        paid_days: '22.00',
        gross_earnings: '23692.31',
        pf_employee: '2030.77',
        net_wages: '21461.54',
      });
    },
  );

  maybeIt(
    '23-6 — the divisor conventions table: 22,413.33 / 22,509.68, then back',
    async () => {
      // The owner-corrected half-day (the previous leg) persists — LOP 4.0
      // on top of the 3.5 leave days — so these rows price paid = divisor − 4.
      for (const [convention, expectedNet, expectedPf] of [
        ['fixed-30', '21986.66', '2080.00'],
        ['calendar', '22096.77', '2090.32'],
      ] as const) {
        const put = await app.inject({
          method: 'PUT',
          url: '/api/v1/payroll/calendar',
          headers: ownerHeaders(),
          payload: {
            effectiveFrom: '2026-10-01',
            divisorConvention: convention,
            cutoffDay: 25,
            payDate: 1,
          },
        });
        expect(put.statusCode).toBe(200);
        const run = await app.inject({
          method: 'POST',
          url: runsUrl,
          headers: ownerHeaders(),
          payload: { month: '2026-10' },
        });
        expect(run.statusCode).toBe(202);
        const queued = JSON.parse(run.body) as { id: string };
        const done = await awaitRun(queued.id);
        expect(done['status']).toBe('completed');
        const a = await payslipOf(employeeA, '2026-10');
        expect(a).toMatchObject({
          divisor_convention: convention,
          net_wages: expectedNet,
          pf_employee: expectedPf,
        });
      }
      // Restore the fixture base.
      const restore = await app.inject({
        method: 'PUT',
        url: '/api/v1/payroll/calendar',
        headers: ownerHeaders(),
        payload: {
          effectiveFrom: '2026-10-01',
          divisorConvention: 'fixed-26',
          cutoffDay: 25,
          payDate: 1,
        },
      });
      expect(restore.statusCode).toBe(200);
    },
  );

  maybeIt(
    '23-6 — the zero-employee company completes with no_employees and zero payslips',
    async () => {
      const strangerHeaders = () => ({
        authorization: `Bearer ${bearerFor(otherOwner)}`,
      });
      const res = await app.inject({
        method: 'POST',
        url: runsUrl,
        headers: strangerHeaders(),
        payload: { month: '2026-10' },
      });
      expect(res.statusCode).toBe(202);
      const queued = JSON.parse(res.body) as { id: string };
      const done = await awaitRun(queued.id, strangerHeaders());
      expect(done.status).toBe('completed');
      expect((done.summary ?? {})['status']).toBe('no_employees');
      expect(await payslipCount('2026-10', otherTenant)).toBe(0);
    },
  );

  maybeIt(
    '23-6 — the pf override lands through a run; the failed run is atomic and retryable',
    async () => {
      // The pf_employee override (the TDS one is the D leg): B pays ₹1,000
      // of PF instead of the computed 1,107.69 — employer share mirrors it.
      const pfOverride = await app.inject({
        method: 'PUT',
        url: `/api/v1/payroll/employees/${empB}/run-override`,
        headers: ownerHeaders(),
        payload: {
          month: '2026-10',
          field: 'pf_employee',
          amount: '1000.00',
          acknowledgedLiability: true,
        },
      });
      expect(pfOverride.statusCode).toBe(200);
      // A bad field is refused by the wire contract.
      const badField = await app.inject({
        method: 'PUT',
        url: `/api/v1/payroll/employees/${empB}/run-override`,
        headers: ownerHeaders(),
        payload: {
          month: '2026-10',
          field: 'esi',
          amount: '1.00',
          acknowledgedLiability: true,
        },
      });
      expect(badField.statusCode).toBe(422);

      const run = await app.inject({
        method: 'POST',
        url: runsUrl,
        headers: ownerHeaders(),
        payload: { month: '2026-10' },
      });
      expect(run.statusCode).toBe(202);
      const queued = JSON.parse(run.body) as { id: string };
      const done = await awaitRun(queued.id);
      expect(done['status']).toBe('completed');
      const b = await payslipOf(empB, '2026-10');
      expect(b).toMatchObject({
        pf_employee: '1000.00',
        pf_employer: '1000.00',
      });

      // THE FAILED PATH: corrupt A's November structure (its formula cites
      // a component outside the library) → the run fails AFTER the compute
      // with ZERO payslip changes, the error is plain English, and a clean
      // re-run completes.
      const before = await payslipOf(employeeA, '2026-11');
      const { rows: novStruct } = await pool.query<{ id: string }>(
        `select s.id from public.salary_structures s
           join public.memberships m on m.id = s.membership_id
          where s.tenant_id = $1 and m.user_id = $2
            and s.effective_from = '2026-11-01'`,
        [tenant, employeeA],
      );
      must(
        await admin
          .from('salary_structures')
          .update({
            lines: [
              {
                componentId: basicComp.id,
                formula: {
                  kind: 'component',
                  componentId: '99999999-9999-4999-8999-999999999999',
                },
              },
            ],
          })
          .eq('id', novStruct[0].id),
      );
      const failing = await app.inject({
        method: 'POST',
        url: runsUrl,
        headers: ownerHeaders(),
        payload: { month: '2026-11' },
      });
      expect(failing.statusCode).toBe(202);
      const failingId = (JSON.parse(failing.body) as { id: string }).id;
      const failedRun = await awaitRun(failingId);
      expect(failedRun['status']).toBe('failed');
      expect(failedRun['errorMessage']).toContain('no longer evaluates');

      // Atomicity: the previous run's payslip is byte-identical.
      const after = await payslipOf(employeeA, '2026-11');
      expect(after['net_wages']).toBe(before['net_wages']);
      expect(after['slip_number']).toBe(before['slip_number']);

      // Repair and retry: the failed run is terminal, the re-run completes.
      must(
        await admin
          .from('salary_structures')
          .update({
            lines: [
              { componentId: basicComp.id, amount: '22000.00' },
              {
                componentId: hraComp.id,
                formula: {
                  kind: 'percent-of',
                  percent: 40,
                  of: { kind: 'component', componentId: basicComp.id },
                },
              },
            ],
          })
          .eq('id', novStruct[0].id),
      );
      const retry = await app.inject({
        method: 'POST',
        url: runsUrl,
        headers: ownerHeaders(),
        payload: { month: '2026-11' },
      });
      expect(retry.statusCode).toBe(202);
      const retryId = (JSON.parse(retry.body) as { id: string }).id;
      expect((await awaitRun(retryId))['status']).toBe('completed');

      // The runs list answers newest-first; another company's run is 404.
      const list = await app.inject({
        method: 'GET',
        url: runsUrl,
        headers: ownerHeaders(),
      });
      expect(list.statusCode).toBe(200);
      const runs = JSON.parse(list.body) as Array<{ month: string }>;
      expect(runs.length).toBeGreaterThan(3);
      const foreign = await app.inject({
        method: 'GET',
        url: `${runsUrl}/${queued.id}`,
        headers: { authorization: `Bearer ${bearerFor(otherOwner)}` },
      });
      expect(foreign.statusCode).toBe(404);
    },
  );

  maybeIt(
    '23-6 — the rejections refuse in plain English and leave zero payslips',
    async () => {
      const beforeBound = await app.inject({
        method: 'POST',
        url: runsUrl,
        headers: ownerHeaders(),
        payload: { month: '2026-08' },
      });
      expect(beforeBound.statusCode).toBe(422);
      expect(beforeBound.body).toContain('2026-09');
      expect(beforeBound.body).toContain('no payroll history');

      const future = await app.inject({
        method: 'POST',
        url: runsUrl,
        headers: ownerHeaders(),
        payload: { month: '2026-12' },
      });
      expect(future.statusCode).toBe(422);
      expect(future.body).toContain('has not started yet');

      for (const month of ['2026-08', '2026-12']) {
        expect(await payslipCount(month)).toBe(0);
      }
      const bad = await app.inject({
        method: 'POST',
        url: runsUrl,
        headers: ownerHeaders(),
        payload: { month: 'october' },
      });
      expect(bad.statusCode).toBe(422);
      expect(bad.body).toContain('YYYY-MM');

      // An employee token is 403 on the whole run surface.
      const forbidden = await app.inject({
        method: 'GET',
        url: runsUrl,
        headers: { authorization: `Bearer ${bearerFor(employeeA)}` },
      });
      expect(forbidden.statusCode).toBe(403);
    },
  );

  // ---- 23-9: off-cycle payout (CAP-10) — October is still unlocked here;
  // the lock legs below freeze it, and the post-lock 409s ride on that. ----
  const offcycle = { bonusLineId: '', orphanLineId: '' };

  maybeIt(
    '23-9 — the staged ₹5,000 bonus rides the fixture D+bonus row: gross, cap clamp, and PF unchanged',
    async () => {
      // Restore employee A's October to the fixture base: the half-day
      // correction from the 23-6 legs goes away, the D-leg override and the
      // insurance head come back.
      must(
        await admin
          .from('attendance_day_overrides')
          .delete()
          .eq('tenant_id', tenant)
          .eq('employee_id', employeeA)
          .eq('work_date', '2026-10-21'),
      );
      const reenact = await app.inject({
        method: 'POST',
        url: headsUrl,
        headers: ownerHeaders(),
        payload: {
          name: 'Insurance',
          kind: 'percent',
          amount: '2',
          basis: 'gross',
          effectiveFrom: '2026-09-01',
        },
      });
      expect(reenact.statusCode).toBe(201);
      const override = await app.inject({
        method: 'PUT',
        url: `/api/v1/payroll/employees/${employeeA}/run-override`,
        headers: ownerHeaders(),
        payload: {
          month: '2026-10',
          field: 'tds',
          amount: '12000.00',
          acknowledgedLiability: true,
        },
      });
      expect(override.statusCode).toBe(200);

      // Stage the bonus for unlocked October.
      const staged = await app.inject({
        method: 'POST',
        url: '/api/v1/payroll/off-cycle-lines',
        headers: ownerHeaders(),
        payload: {
          membershipId: await membershipIdOf(employeeA),
          month: '2026-10',
          label: 'Festival bonus',
          amount: 5000,
        },
      });
      expect(staged.statusCode).toBe(201);
      const stagedBody = JSON.parse(staged.body) as {
        id: string;
        status: string;
        tag: string;
        amount: number;
        employeeName: string | null;
      };
      offcycle.bonusLineId = stagedBody.id;
      expect(stagedBody).toMatchObject({
        status: 'staged',
        tag: 'bonus', // the default tag
        amount: 5000,
      });
      expect(stagedBody.employeeName).toBeTruthy();

      // The same (employee, month, label) again is a 409 naming the dup.
      const dup = await app.inject({
        method: 'POST',
        url: '/api/v1/payroll/off-cycle-lines',
        headers: ownerHeaders(),
        payload: {
          membershipId: await membershipIdOf(employeeA),
          month: '2026-10',
          label: 'Festival bonus',
          amount: 5000,
        },
      });
      expect(dup.statusCode).toBe(409);
      expect(
        (JSON.parse(dup.body) as { error_code: string })['error_code'],
      ).toBe('DUPLICATE_RESOURCE');

      const res = await app.inject({
        method: 'POST',
        url: runsUrl,
        headers: ownerHeaders(),
        payload: { month: '2026-10' },
      });
      expect(res.statusCode).toBe(202);
      const done = await awaitRun(
        (JSON.parse(res.body) as { id: string })['id'],
      );
      expect(done['status']).toBe('completed');

      const a = await payslipOf(employeeA, '2026-10');
      const aEarnings = a['earning_lines'] as Array<{
        name: string;
        amount: string;
      }>;
      expect(aEarnings).toEqual(
        expect.arrayContaining([
          { name: 'Off-cycle: Festival bonus', amount: '5000.00' },
        ]),
      );
      // gross = Basic 17,307.69 + HRA 6,923.08 + the flat bonus = 29,230.77 —
      // the cap basis includes the line (fixture G: D + bonus row).
      expect(a).toMatchObject({ gross_earnings: '29230.77' });
      // Percentage heads compute on the EARNED basis — the bonus is in the
      // post-LOP gross, so insurance is 2% × 29,230.77 = 584.62 (CAP-6's
      // basis rule; the fixture's "14,761.54" shorthand kept variant D's
      // value). Deductions 14,861.54 > cap 14,615.39 → the clamp scales
      // each line: PF 2,042.52 + TDS 11,801.24 + insurance+PT 771.63
      // = 14,615.39; net 14,615.38; excess 246.15 raised.
      expect(a).toMatchObject({
        pf_employee: '2042.52',
        tds: '11801.24',
        other_deductions: '771.63',
        total_deductions: '14615.39',
        net_wages: '14615.38',
      });
      // The unclamped PF base is untouched by a BONUS (2,076.92 = 12% ×
      // earned basic 17,307.69) — the wage-tag leg below proves the join.
      const { rows: pf } = await pool.query<{ n: number }>(
        `select count(*)::int as n from public.payroll_recovery_lines
          where tenant_id = $1 and month_raised = '2026-10'`,
        [tenant],
      );
      expect(pf[0]['n']).toBe(1);
      expect((done.summary ?? {})['recovery']).toMatchObject({
        outstandingBefore: '0.00',
        outstandingAfter: '246.15',
        raisedThisRun: '246.15',
      });
      // No other employee's payslip moves (B rides its pf override).
      const b = await payslipOf(empB, '2026-10');
      expect(b).toMatchObject({
        pf_employee: '1000.00',
        pf_employer: '1000.00',
      });
    },
  );

  maybeIt(
    '23-9 — the re-run keeps exactly one payslip with the line intact and re-raises its own excess without duplicating it',
    async () => {
      const res = await app.inject({
        method: 'POST',
        url: runsUrl,
        headers: ownerHeaders(),
        payload: { month: '2026-10' },
      });
      expect(res.statusCode).toBe(202);
      const done = await awaitRun(
        (JSON.parse(res.body) as { id: string })['id'],
      );
      expect(done['status']).toBe('completed');

      expect(await payslipCount('2026-10')).toBeGreaterThan(0);
      const a = await payslipOf(employeeA, '2026-10');
      const aEarnings = a['earning_lines'] as Array<{ name: string }>;
      expect(aEarnings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'Off-cycle: Festival bonus' }),
        ]),
      );
      expect(a).toMatchObject({ net_wages: '14615.38' });
      // The line the run consumed is applied now.
      const { rows: line } = await pool.query<{ status: string }>(
        `select status from public.payroll_off_cycle_lines where id = $1`,
        [offcycle.bonusLineId],
      );
      expect(line[0]['status']).toBe('applied');
      // October's own raised recovery is NOT absorbed by its own re-run
      // (month_raised filter) and NOT duplicated (untouched row deleted,
      // fresh excess re-raised) — exactly one row, outstanding intact.
      const { rows: recovery } = await pool.query<{
        n: number;
        outstanding: string;
      }>(
        `select count(*)::int as n,
                (array_agg(outstanding_amount::text))[1] as outstanding
           from public.payroll_recovery_lines
          where tenant_id = $1 and month_raised = '2026-10'`,
        [tenant],
      );
      expect(recovery[0]['n']).toBe(1);
      expect(recovery[0]['outstanding']).toBe('246.15');
      expect((done.summary ?? {})['recovery']).toMatchObject({
        outstandingBefore: '246.15',
        outstandingAfter: '246.15',
        raisedThisRun: '246.15',
      });
    },
  );

  maybeIt(
    '23-9 — a wage-tagged line joins the PF base; a bonus never does (empI, no clamp noise)',
    async () => {
      // empI (variant I: earned basic 19,230.77, PF 2,307.69): a ₹1,000
      // wage arrear joins the PF wages → 12% × 20,230.77 = 2,427.69.
      const staged = await app.inject({
        method: 'POST',
        url: '/api/v1/payroll/off-cycle-lines',
        headers: ownerHeaders(),
        payload: {
          membershipId: await membershipIdOf(empI),
          month: '2026-10',
          label: 'Arrear wage',
          amount: 1000,
          tag: 'wage',
        },
      });
      expect(staged.statusCode).toBe(201);
      const res = await app.inject({
        method: 'POST',
        url: runsUrl,
        headers: ownerHeaders(),
        payload: { month: '2026-10' },
      });
      expect(res.statusCode).toBe(202);
      await awaitRun((JSON.parse(res.body) as { id: string })['id']);

      const i = await payslipOf(empI, '2026-10');
      const iEarnings = i['earning_lines'] as Array<{
        name: string;
        amount: string;
      }>;
      expect(iEarnings).toEqual(
        expect.arrayContaining([
          { name: 'Off-cycle: Arrear wage', amount: '1000.00' },
        ]),
      );
      expect(i).toMatchObject({
        pf_employee: '2427.69',
        gross_earnings: '27923.08',
      });
    },
  );

  maybeIt(
    '23-9 — a line whose employee the run skips stays staged: listed as orphaned, re-targeted to another unlocked month',
    async () => {
      // empNoPan has a structure but no join date in a moment: the staging
      // gate is satisfied, the run then skips them.
      const staged = await app.inject({
        method: 'POST',
        url: '/api/v1/payroll/off-cycle-lines',
        headers: ownerHeaders(),
        payload: {
          membershipId: await membershipIdOf(empNoPan),
          month: '2026-10',
          label: 'Referral bonus',
          amount: 2000,
        },
      });
      expect(staged.statusCode).toBe(201);
      offcycle.orphanLineId = (JSON.parse(staged.body) as { id: string }).id;

      const cleared = await app.inject({
        method: 'PATCH',
        url: employmentUrl(empNoPan),
        headers: ownerHeaders(),
        payload: { joinDate: null },
      });
      expect(cleared.statusCode).toBe(200);

      const res = await app.inject({
        method: 'POST',
        url: runsUrl,
        headers: ownerHeaders(),
        payload: { month: '2026-10' },
      });
      expect(res.statusCode).toBe(202);
      const done = await awaitRun(
        (JSON.parse(res.body) as { id: string })['id'],
      );
      expect(done['status']).toBe('completed');

      const summary = done.summary ?? {};
      const orphaned = summary['offCycle'] as {
        orphaned: Array<{ employee: string; label: string; amount: string }>;
      };
      expect(orphaned['orphaned']).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            label: 'Referral bonus',
            amount: '2000.00',
          }),
        ]),
      );
      expect(orphaned['orphaned'][0]['employee']).toBeTruthy();
      // Neither applied nor dropped: still staged in the DB.
      const { rows: line } = await pool.query<{
        status: string;
        month: string;
      }>(
        `select status, month from public.payroll_off_cycle_lines where id = $1`,
        [offcycle.orphanLineId],
      );
      expect(line[0]).toMatchObject({ status: 'staged', month: '2026-10' });

      // The remedy: re-target to another unlocked month (the CURRENT month
      // may even be locked — the target's state is what gates).
      const restore = await app.inject({
        method: 'PATCH',
        url: employmentUrl(empNoPan),
        headers: ownerHeaders(),
        payload: { joinDate: '2026-09-01' },
      });
      expect(restore.statusCode).toBe(200);
      const retarget = await app.inject({
        method: 'PATCH',
        url: `/api/v1/payroll/off-cycle-lines/${offcycle.orphanLineId}`,
        headers: ownerHeaders(),
        payload: { month: '2026-11' },
      });
      expect(retarget.statusCode).toBe(200);
      expect(JSON.parse(retarget.body)).toMatchObject({
        month: '2026-11',
        status: 'staged',
      });

      // A final October re-run (join date restored, the orphan now living
      // on November) gives EMP-014 its October payslip back — the run
      // surface is clean for the lock and snapshot legs below.
      const res2 = await app.inject({
        method: 'POST',
        url: runsUrl,
        headers: ownerHeaders(),
        payload: { month: '2026-10' },
      });
      expect(res2.statusCode).toBe(202);
      expect(
        (await awaitRun((JSON.parse(res2.body) as { id: string })['id']))[
          'status'
        ],
      ).toBe('completed');
      const { rows: back } = await pool.query<{ n: number }>(
        `select count(*)::int as n from public.payroll_payslips p
           join public.memberships m on m.id = p.membership_id
          where p.tenant_id = $1 and p.salary_period = '2026-10'
            and m.user_id = $2`,
        [tenant, empNoPan],
      );
      expect(back[0]['n']).toBe(1);
    },
  );

  maybeIt(
    '23-9 — November absorbs October’s raised recovery subject to the cap and consumes the re-targeted line',
    async () => {
      // Retire the D+bonus block's insurance head first so November prices
      // exactly the fixture row (PF + TDS + PT) plus the absorption.
      const { rows: insuranceRow } = await pool.query<{ id: string }>(
        `select id from public.payroll_deduction_heads
          where tenant_id = $1 and name = 'Insurance' limit 1`,
        [tenant],
      );
      const retire = await app.inject({
        method: 'PUT',
        url: `${headsUrl}/${insuranceRow[0]['id']}/deactivate`,
        headers: ownerHeaders(),
        payload: { confirm: true },
      });
      expect(retire.statusCode).toBe(200);

      const res = await app.inject({
        method: 'POST',
        url: runsUrl,
        headers: ownerHeaders(),
        payload: { month: '2026-11' },
      });
      expect(res.statusCode).toBe(202);
      const done = await awaitRun(
        (JSON.parse(res.body) as { id: string })['id'],
      );
      expect(done['status']).toBe('completed');

      // The re-targeted orphan line rode the November run (applied now).
      const { rows: line } = await pool.query<{ status: string }>(
        `select status from public.payroll_off_cycle_lines where id = $1`,
        [offcycle.orphanLineId],
      );
      expect(line[0]['status']).toBe('applied');
      const noPan = await payslipOf(empNoPan, '2026-11');
      expect(noPan['earning_lines']).toEqual(
        expect.arrayContaining([
          { name: 'Off-cycle: Referral bonus', amount: '2000.00' },
        ]),
      );

      // October's ₹146.15 excess is absorbed by November's run (a LATER
      // month absorbs; cap 14,807.70 not binding) — outstanding closes.
      const a = await payslipOf(employeeA, '2026-11');
      const aDeductions = a['deduction_lines'] as Array<{
        source: string;
        amount: string;
      }>;
      expect(aDeductions).toEqual(
        expect.arrayContaining([
          { source: 'recovery:2026-10', amount: '246.15' },
        ]),
      );
      // PF 2,538.46 + TDS 0 + PT 200 + recovery 246.15 = 2,984.61; net
      // 26,876.93 − 246.15 = 26,630.78 (the fixture November row minus the
      // absorbed excess).
      expect(a).toMatchObject({
        total_deductions: '2984.61',
        net_wages: '26630.78',
      });
      expect((done.summary ?? {})['recovery']).toMatchObject({
        outstandingBefore: '246.15',
        outstandingAfter: '0.00',
        raisedThisRun: '0.00',
      });
      const { rows: open } = await pool.query<{ n: number }>(
        `select count(*)::int as n from public.payroll_recovery_lines
          where tenant_id = $1 and outstanding_amount > 0`,
        [tenant],
      );
      expect(open[0]['n']).toBe(0);
    },
  );

  maybeIt(
    '23-9 — the validation matrix refuses in plain English and writes nothing',
    async () => {
      const url = '/api/v1/payroll/off-cycle-lines';
      const memberId = await membershipIdOf(employeeA);
      const stage = (payload: Record<string, unknown>) =>
        app.inject({
          method: 'POST',
          url,
          headers: ownerHeaders(),
          payload,
        });

      const zero = await stage({
        membershipId: memberId,
        month: '2026-10',
        label: 'Zero bonus',
        amount: 0,
      });
      expect(zero.statusCode).toBe(422);
      expect(zero.body).toContain('cannot be zero');

      const unacked = await stage({
        membershipId: memberId,
        month: '2026-10',
        label: 'Clawback',
        amount: -500,
      });
      expect(unacked.statusCode).toBe(422);
      expect(unacked.body).toContain('employer-liability');

      const future = await stage({
        membershipId: memberId,
        month: '2026-12',
        label: 'Too early',
        amount: 100,
      });
      expect(future.statusCode).toBe(422);
      expect(future.body).toContain('has not started yet');

      const belowBound = await stage({
        membershipId: memberId,
        month: '2026-08',
        label: 'Before payroll',
        amount: 100,
      });
      expect(belowBound.statusCode).toBe(422);
      expect(belowBound.body).toContain('no payroll history');

      // The owner's own membership is not an employee — the staging gate
      // refuses before a structure is even looked for (the run population
      // excludes admins; a staged line would orphan forever).
      const notEmployee = await stage({
        membershipId: await membershipIdOf(owner),
        month: '2026-10',
        label: 'Owner attempt',
        amount: 100,
      });
      expect(notEmployee.statusCode).toBe(422);
      expect(notEmployee.body).toContain('active employee');

      // An employee token is 403 on the whole staging surface.
      const forbidden = await app.inject({
        method: 'POST',
        url,
        headers: { authorization: `Bearer ${bearerFor(employeeA)}` },
        payload: {
          membershipId: memberId,
          month: '2026-10',
          label: 'Employee attempt',
          amount: 100,
        },
      });
      expect(forbidden.statusCode).toBe(403);

      // Nothing leaked through: still exactly the three lines this block staged.
      const { rows: count } = await pool.query<{ n: number }>(
        `select count(*)::int as n from public.payroll_off_cycle_lines where tenant_id = $1`,
        [tenant],
      );
      expect(count[0]['n']).toBe(3);
    },
  );

  maybeIt(
    '23-9 — an acknowledged negative line lands as an off-cycle recovery deduction; a staged line can be cancelled',
    async () => {
      const memberId = await membershipIdOf(employeeA);
      const stage = (payload: Record<string, unknown>) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/payroll/off-cycle-lines',
          headers: ownerHeaders(),
          payload,
        });

      // The negative line WITH the server-enforced acknowledgment — the
      // journey's first end-to-end recovery-shaped off-cycle line.
      const staged = await stage({
        membershipId: memberId,
        month: '2026-11',
        label: 'Advance clawback',
        amount: -1200,
        acknowledged: true,
      });
      expect(staged.statusCode).toBe(201);
      const clawbackId = (JSON.parse(staged.body) as { id: string }).id;

      // The cancel path (owner decision): a mistaken staging can be
      // withdrawn while its month is unlocked.
      const doomed = await stage({
        membershipId: memberId,
        month: '2026-11',
        label: 'Cancel me',
        amount: 100,
      });
      expect(doomed.statusCode).toBe(201);
      const doomedId = (JSON.parse(doomed.body) as { id: string }).id;
      const cancelled = await app.inject({
        method: 'DELETE',
        url: `/api/v1/payroll/off-cycle-lines/${doomedId}`,
        headers: ownerHeaders(),
      });
      expect(cancelled.statusCode).toBe(204);
      const { rows: gone } = await pool.query<{ n: number }>(
        `select count(*)::int as n from public.payroll_off_cycle_lines where id = $1`,
        [doomedId],
      );
      expect(gone[0]['n']).toBe(0);
      const goneAgain = await app.inject({
        method: 'DELETE',
        url: `/api/v1/payroll/off-cycle-lines/${doomedId}`,
        headers: ownerHeaders(),
      });
      expect(goneAgain.statusCode).toBe(404);

      // November re-runs with the clawback riding: PF 2,538.46 + PT 200 +
      // the flat clawback 1,200 = 3,938.46 (TDS 0, cap not binding) —
      // net 29,615.39 − 3,938.46 = 25,676.93.
      const res = await app.inject({
        method: 'POST',
        url: runsUrl,
        headers: ownerHeaders(),
        payload: { month: '2026-11' },
      });
      expect(res.statusCode).toBe(202);
      const done = await awaitRun((JSON.parse(res.body) as { id: string }).id);
      expect(done['status']).toBe('completed');
      const a = await payslipOf(employeeA, '2026-11');
      expect(a['deduction_lines']).toEqual(
        expect.arrayContaining([
          { source: 'offcycle-recovery:Advance clawback', amount: '1200.00' },
        ]),
      );
      expect(a).toMatchObject({
        total_deductions: '3938.46',
        net_wages: '25676.93',
      });
      expect((done.summary ?? {})['recovery']).toMatchObject({
        outstandingBefore: '0.00',
        outstandingAfter: '0.00',
        raisedThisRun: '0.00',
      });
      const { rows: line } = await pool.query<{ status: string }>(
        `select status from public.payroll_off_cycle_lines where id = $1`,
        [clawbackId],
      );
      expect(line[0]['status']).toBe('applied');

      // The applied line rides the re-run (same slip) — and is immutable.
      const res2 = await app.inject({
        method: 'POST',
        url: runsUrl,
        headers: ownerHeaders(),
        payload: { month: '2026-11' },
      });
      expect(res2.statusCode).toBe(202);
      await awaitRun((JSON.parse(res2.body) as { id: string }).id);
      const a2 = await payslipOf(employeeA, '2026-11');
      expect(a2).toMatchObject({
        total_deductions: '3938.46',
        net_wages: '25676.93',
      });
      const appliedCancel = await app.inject({
        method: 'DELETE',
        url: `/api/v1/payroll/off-cycle-lines/${clawbackId}`,
        headers: ownerHeaders(),
      });
      expect(appliedCancel.statusCode).toBe(422);
      expect(appliedCancel.body).toContain('cannot be cancelled');
    },
  );

  maybeIt(
    '23-9 — a September recovery rolls forward and November absorbs two open rows BY ROW ID (the F1 mis-pair guard)',
    async () => {
      // Re-enact the Insurance head: the absorption leg retired it to price
      // November exactly, but October's breach (and the snapshot legs'
      // pinned D+bonus numbers) need it back before this block re-runs
      // October.
      const reenact = await app.inject({
        method: 'POST',
        url: headsUrl,
        headers: ownerHeaders(),
        payload: {
          name: 'Insurance',
          kind: 'percent',
          amount: '2',
          basis: 'gross',
          effectiveFrom: '2026-09-01',
        },
      });
      expect(reenact.statusCode).toBe(201);

      // Reopen October's row: November already absorbed its money, so the
      // re-run's fresh excess MERGES into the surviving row (original grows,
      // the absorbed history stays) instead of violating the unique.
      const resOct = await app.inject({
        method: 'POST',
        url: runsUrl,
        headers: ownerHeaders(),
        payload: { month: '2026-10' },
      });
      expect(resOct.statusCode).toBe(202);
      await awaitRun((JSON.parse(resOct.body) as { id: string }).id);
      const { rows: octRow } = await pool.query<{
        n: number;
        outstanding: string;
        original: string;
      }>(
        `select count(*)::int as n,
                (array_agg(outstanding_amount::text))[1] as outstanding,
                (array_agg(original_amount::text))[1] as original
           from public.payroll_recovery_lines
          where tenant_id = $1 and month_raised = '2026-10'`,
        [tenant],
      );
      expect(octRow[0]['n']).toBe(1);
      expect(octRow[0]['outstanding']).toBe('246.15');
      // 246.15 absorbed by November (real money) + 246.15 re-raised now.
      expect(octRow[0]['original']).toBe('492.30');

      // Force a September breach: a big acknowledged clawback for A.
      // PF 1,800 (the ₹15,000 ceiling binds) + insurance 560 + PT 200 +
      // clawback 30,000 = 32,560 vs cap 14,000 (gross 28,000) →
      // proportional clamp → excess 18,560 raised.
      const staged = await app.inject({
        method: 'POST',
        url: '/api/v1/payroll/off-cycle-lines',
        headers: ownerHeaders(),
        payload: {
          membershipId: await membershipIdOf(employeeA),
          month: '2026-09',
          label: 'September clawback',
          amount: -30000,
          acknowledged: true,
        },
      });
      expect(staged.statusCode).toBe(201);
      const resSep = await app.inject({
        method: 'POST',
        url: runsUrl,
        headers: ownerHeaders(),
        payload: { month: '2026-09' },
      });
      expect(resSep.statusCode).toBe(202);
      const doneSep = await awaitRun(
        (JSON.parse(resSep.body) as { id: string }).id,
      );
      expect(doneSep['status']).toBe('completed');
      const sep = await payslipOf(employeeA, '2026-09');
      expect(sep).toMatchObject({
        total_deductions: '14000.00',
        net_wages: '14000.00',
      });
      expect(sep['deduction_lines']).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            source: 'offcycle-recovery:September clawback',
          }),
        ]),
      );
      expect((doneSep.summary ?? {})['recovery']).toMatchObject({
        outstandingBefore: '246.15',
        outstandingAfter: '18806.15',
        raisedThisRun: '18560.00',
      });

      // November absorbs BOTH open rows (month_raised < 2026-11) under the
      // cap. The clamp sorts deduction lines by amount DESC, so the big
      // September line pairs FIRST — a positional walk would drain the
      // WRONG rows; each row must decrement by exactly its own line.
      const resNov = await app.inject({
        method: 'POST',
        url: runsUrl,
        headers: ownerHeaders(),
        payload: { month: '2026-11' },
      });
      expect(resNov.statusCode).toBe(202);
      const doneNov = await awaitRun(
        (JSON.parse(resNov.body) as { id: string }).id,
      );
      expect(doneNov['status']).toBe('completed');
      const a = await payslipOf(employeeA, '2026-11');
      const aDeductions = a['deduction_lines'] as Array<{
        source: string;
        amount: string;
      }>;
      const sepAbsorbed = Number(
        aDeductions.find((l) => l.source === 'recovery:2026-09')?.amount,
      );
      const octAbsorbed = Number(
        aDeductions.find((l) => l.source === 'recovery:2026-10')?.amount,
      );
      // The mis-pair precondition holds: the sort disagrees with the rows'
      // created_at order.
      expect(sepAbsorbed).toBeGreaterThan(octAbsorbed);
      const { rows: after } = await pool.query<{
        month_raised: string;
        outstanding: string;
      }>(
        `select month_raised, outstanding_amount::text as outstanding
           from public.payroll_recovery_lines
          where tenant_id = $1 and membership_id = $2
            and month_raised in ('2026-09', '2026-10')
          order by month_raised`,
        [tenant, await membershipIdOf(employeeA)],
      );
      const byMonth = new Map(
        after.map((r) => [r.month_raised, Number(r.outstanding)]),
      );
      expect(byMonth.get('2026-09')).toBe(
        Math.max(0, Math.round((18560 - sepAbsorbed) * 100) / 100),
      );
      expect(byMonth.get('2026-10')).toBe(
        Math.max(0, Math.round((246.15 - octAbsorbed) * 100) / 100),
      );
      // The breach persists: November raises its own excess on top.
      expect(a).toMatchObject({
        total_deductions: '14807.70',
        net_wages: '14807.69',
      });
    },
  );

  maybeIt(
    '23-9 — the leaver’s final run: the TDS remainder deducts in full, the clawback deducts past the cap, nothing new is raised',
    async () => {
      // An exit ON/BEFORE the cut-off makes the month's own run final
      // (isFinalRun owns Nov 20 to November; the payable window is
      // Nov 1–20, so the leaver's last slip is this run's).
      const exited = await app.inject({
        method: 'PATCH',
        url: employmentUrl(empNoPan),
        headers: ownerHeaders(),
        payload: { exitDate: '2026-11-20' },
      });
      expect(exited.statusCode).toBe(200);

      // A huge settlement bonus makes the projection's TDS remainder
      // non-zero; an acknowledged clawback must deduct past the 50% cap.
      const memberId = await membershipIdOf(empNoPan);
      const stage = (payload: Record<string, unknown>) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/payroll/off-cycle-lines',
          headers: ownerHeaders(),
          payload,
        });
      const bonus = await stage({
        membershipId: memberId,
        month: '2026-11',
        label: 'Final settlement bonus',
        amount: 2000000,
      });
      expect(bonus.statusCode).toBe(201);
      const bonusId = (JSON.parse(bonus.body) as { id: string }).id;
      const clawback = await stage({
        membershipId: memberId,
        month: '2026-11',
        label: 'Leaver clawback',
        amount: -100000,
        acknowledged: true,
      });
      expect(clawback.statusCode).toBe(201);
      const clawbackId = (JSON.parse(clawback.body) as { id: string }).id;

      const res = await app.inject({
        method: 'POST',
        url: runsUrl,
        headers: ownerHeaders(),
        payload: { month: '2026-11' },
      });
      expect(res.statusCode).toBe(202);
      const done = await awaitRun((JSON.parse(res.body) as { id: string }).id);
      expect(done['status']).toBe('completed');

      const p = await payslipOf(empNoPan, '2026-11');
      expect(p['earning_lines']).toEqual(
        expect.arrayContaining([
          { name: 'Off-cycle: Final settlement bonus', amount: '2000000.00' },
        ]),
      );
      expect(p['deduction_lines']).toEqual(
        expect.arrayContaining([
          { source: 'offcycle-recovery:Leaver clawback', amount: '100000.00' },
        ]),
      );

      // The TDS the engine must have used: the projection with
      // remainingFyMonths = 1 (IN FULL). Asserted against the same pure
      // function the engine calls, with the structure read the way the
      // engine evaluates it (fixed amounts + percent-of-basic formulas) —
      // so a regression to the calendar spread (or to the override path)
      // fails.
      const { rows: st } = await pool.query<{
        lines: Array<{
          componentId: string;
          amount?: string;
          formula?: {
            kind: string;
            percent?: number;
            of?: { kind: string; componentId: string };
          };
        }>;
      }>(
        `select lines from public.salary_structures
          where tenant_id = $1 and membership_id = $2
            and effective_from <= '2026-11-01'
          order by effective_from desc limit 1`,
        [tenant, memberId],
      );
      const structureLines = st[0]['lines'] ?? [];
      const monthlyStructure = structureLines.reduce((sum, l) => {
        if (l['amount'] !== undefined) return sum + Number(l['amount']);
        if (
          l['formula']?.['kind'] === 'percent-of' &&
          l['formula']?.['of']?.['componentId'] === basicComp.id
        ) {
          const basic = Number(
            structureLines.find((b) => b['componentId'] === basicComp.id)?.[
              'amount'
            ] ?? 0,
          );
          return sum + ((l['formula']?.['percent'] ?? 0) / 100) * basic;
        }
        return sum;
      }, 0);
      const { rows: prior } = await pool.query<{ tds: string }>(
        `select coalesce(sum(p.tds), 0)::text as tds
           from public.payroll_payslips p
           join public.memberships m on m.id = p.membership_id
          where p.tenant_id = $1 and m.user_id = $2
            and p.salary_period >= '2026-04'
            and p.salary_period < '2026-11'`,
        [tenant, empNoPan],
      );
      const input = {
        monthlyStructure,
        monthsEmployedInFy: monthsEmployedInFy('2026-09-01', '2026-11-20'),
        priorFyTds: Number(prior[0]['tds']),
        offCycleAnnual: 2002000 + -100000, // the signed sum — the applied
        // referral line rides this run too, so it joins the annual
      };
      const expected = tdsProjection({ ...input, remainingFyMonths: 1 });
      const spread = tdsProjection({ ...input, remainingFyMonths: 5 });
      expect(expected).not.toBe('0.00'); // the annual join is observable
      expect(expected).not.toBe(spread); // the final-run rule is observable
      expect(p['tds']).toBe(expected);

      // The slip's identity holds (no floor bite at these sizes) and the
      // net is what the slip itself reports.
      expect(Number(p['net_wages'])).toBeGreaterThanOrEqual(0);
      expect(
        Math.round(
          (Number(p['gross_earnings']) - Number(p['total_deductions'])) * 100,
        ) / 100,
      ).toBe(Number(p['net_wages']));

      // A final run raises nothing for the leaver — no eternal recovery row.
      const { rows: leaverRows } = await pool.query<{ n: number }>(
        `select count(*)::int as n from public.payroll_recovery_lines r
            join public.memberships m on m.id = r.membership_id
           where r.tenant_id = $1 and m.user_id = $2`,
        [tenant, empNoPan],
      );
      expect(leaverRows[0]['n']).toBe(0);

      // Both lines applied.
      const { rows: applied } = await pool.query<{ n: number }>(
        `select count(*)::int as n from public.payroll_off_cycle_lines
          where id = any($1::uuid[]) and status = 'applied'`,
        [[bonusId, clawbackId]],
      );
      expect(applied[0]['n']).toBe(2);
    },
  );

  maybeIt(
    '23-7 — a month with no completed run cannot be locked (run payroll first)',
    async () => {
      // Never ran: 2026-07 has no runs at all.
      const neverRan = await app.inject({
        method: 'POST',
        url: '/api/v1/payroll/months/2026-07/lock',
        headers: ownerHeaders(),
      });
      expect(neverRan.statusCode).toBe(409);
      expect(neverRan.body).toContain('PAYROLL_MONTH_NOT_RUN');
      expect(neverRan.body).toContain('run payroll first');

      // Failed-only: a failed run row is still zero payslips — the same
      // refusal, never a lock over nothing.
      must(
        await admin.from('payroll_runs').insert({
          tenant_id: tenant,
          month: '2026-07',
          status: 'failed',
          initiated_by: owner,
          error_message: 'fixture: the executor died',
          started_at: new Date().toISOString(),
          finished_at: new Date().toISOString(),
        }),
      );
      const failedOnly = await app.inject({
        method: 'POST',
        url: '/api/v1/payroll/months/2026-07/lock',
        headers: ownerHeaders(),
      });
      expect(failedOnly.statusCode).toBe(409);
      expect(failedOnly.body).toContain('PAYROLL_MONTH_NOT_RUN');
      expect(await payslipCount('2026-07')).toBe(0);

      // A bad month key is the 422, before any read.
      const badKey = await app.inject({
        method: 'POST',
        url: '/api/v1/payroll/months/october/lock',
        headers: ownerHeaders(),
      });
      expect(badKey.statusCode).toBe(422);
      expect(badKey.body).toContain('YYYY-MM');
    },
  );

  maybeIt(
    '23-7 — October locks: the confirmation, the status flip, and every refusal',
    async () => {
      const before = await app.inject({
        method: 'GET',
        url: '/api/v1/payroll/months/2026-10',
        headers: ownerHeaders(),
      });
      expect(before.statusCode).toBe(200);
      expect((JSON.parse(before.body) as { locked: boolean }).locked).toBe(
        false,
      );

      const lock = await app.inject({
        method: 'POST',
        url: '/api/v1/payroll/months/2026-10/lock',
        headers: ownerHeaders(),
      });
      expect(lock.statusCode).toBe(200);
      const lockBody = JSON.parse(lock.body) as {
        month: string;
        lockedBy: string;
        confirmation: Record<string, unknown>;
      };
      expect(lockBody.month).toBe('2026-10');
      expect(lockBody.lockedBy).toBe(owner);
      expect(String(lockBody.confirmation['statement'])).toContain('2026-10');
      expect(String(lockBody.confirmation['permanence'])).toContain(
        'cannot be undone',
      );
      expect(String(lockBody.confirmation['remedy'])).toContain(
        'extra payment',
      );
      // 23-9: the confirmation LISTS the month's staged lines — by lock
      // time this block consumed them all, so the list is empty.
      expect(lockBody.confirmation['stagedOffCycleLines']).toEqual([]);

      // The readback: the lock row (API + DB) and the month-status flip.
      const readback = await app.inject({
        method: 'GET',
        url: '/api/v1/payroll/months/2026-10/lock',
        headers: ownerHeaders(),
      });
      expect(readback.statusCode).toBe(200);
      expect(JSON.parse(readback.body)).toMatchObject({
        month: '2026-10',
        lockedBy: owner,
      });
      const { rows: lockRows } = await pool.query(
        `select month, locked_by from public.payroll_month_locks
          where tenant_id = $1 and month = '2026-10'`,
        [tenant],
      );
      expect(lockRows).toHaveLength(1);
      const statusAfter = await app.inject({
        method: 'GET',
        url: '/api/v1/payroll/months/2026-10',
        headers: ownerHeaders(),
      });
      expect((JSON.parse(statusAfter.body) as { locked: boolean }).locked).toBe(
        true,
      );

      // An unlocked month has no lock row — a plain 404.
      const unlocked = await app.inject({
        method: 'GET',
        url: '/api/v1/payroll/months/2026-11/lock',
        headers: ownerHeaders(),
      });
      expect(unlocked.statusCode).toBe(404);

      // Re-lock is a 409 naming the permanence — never a silent rewrite.
      const slipsBefore = await payslipCount('2026-10');
      const relock = await app.inject({
        method: 'POST',
        url: '/api/v1/payroll/months/2026-10/lock',
        headers: ownerHeaders(),
      });
      expect(relock.statusCode).toBe(409);
      expect(relock.body).toContain('PAYROLL_MONTH_LOCKED');
      expect(relock.body).toContain('cannot be undone');

      // Re-running a locked month is refused and touches zero payslips.
      const rerun = await app.inject({
        method: 'POST',
        url: runsUrl,
        headers: ownerHeaders(),
        payload: { month: '2026-10' },
      });
      expect(rerun.statusCode).toBe(409);
      expect(rerun.body).toContain('PAYROLL_MONTH_LOCKED');
      expect(await payslipCount('2026-10')).toBe(slipsBefore);

      // A run override on a locked month is refused too — the month cannot
      // re-run, so the override could never take effect.
      const lockedOverride = await app.inject({
        method: 'PUT',
        url: `/api/v1/payroll/employees/${employeeA}/run-override`,
        headers: ownerHeaders(),
        payload: {
          month: '2026-10',
          field: 'pf_employee',
          amount: '1000',
          acknowledgedLiability: true,
        },
      });
      expect(lockedOverride.statusCode).toBe(409);
      expect(lockedOverride.body).toContain('PAYROLL_MONTH_LOCKED');
    },
  );

  maybeIt(
    '23-7 follow-up — the leave write paths freeze the same way: apply + approve refuse, reject stays live',
    async () => {
      // October is locked by the previous leg. An owner on-behalf apply
      // covering a frozen date is refused WHOLE — and the gate answers
      // before the eligibility facts, so this fixed fixture date needs no
      // real-"today" arithmetic to stay stable across future runs.
      const applyFrozen = await app.inject({
        method: 'POST',
        url: '/api/v1/attendance/leave/on-behalf',
        headers: { ...ownerHeaders(), 'x-idempotency-key': randomUUID() },
        payload: {
          employeeId: employeeA,
          startDate: '2026-10-20',
          endDate: '2026-10-21',
          part: 'full_day',
          reason: 'payroll lock leave probe',
        },
      });
      expect(applyFrozen.statusCode).toBe(409);
      expect(applyFrozen.body).toContain('PAYROLL_MONTH_LOCKED');
      expect(applyFrozen.body).toContain('2026-10 is locked');
      const { rows: written } = await pool.query<{
        n: number;
      }>(
        `select count(*)::int as n from public.leave_requests
          where tenant_id = $1 and reason = 'payroll lock leave probe'`,
        [tenant],
      );
      expect(written[0].n).toBe(0); // the refusal left nothing behind

      // A pending request seeded beside the lock cannot be approved after
      // it — the run already consumed those days' LOP.
      const approveId = await seedLeaveRequest({
        dates: ['2026-10-08'],
        state: 'pending',
      });
      const approve = await app.inject({
        method: 'POST',
        url: `/api/v1/attendance/leave/${approveId}/approve`,
        headers: ownerHeaders(),
      });
      expect(approve.statusCode).toBe(409);
      expect(approve.body).toContain('PAYROLL_MONTH_LOCKED');
      const { rows: stillPending } = await pool.query<{ state: string }>(
        `select state from public.leave_request_days
          where leave_request_id = $1 order by leave_date`,
        [approveId],
      );
      expect(stillPending.map((r) => r.state)).toEqual(['pending']); // no transition

      // Reject stays UNGATED: a pending day never fed the run, so the
      // owner can still clear the queue — the queue-hygiene half of the
      // same freeze rule.
      const rejectId = await seedLeaveRequest({
        dates: ['2026-10-09'],
        state: 'pending',
      });
      const reject = await app.inject({
        method: 'POST',
        url: `/api/v1/attendance/leave/${rejectId}/reject`,
        headers: ownerHeaders(),
        payload: { reason: 'stale after the lock' },
      });
      expect(reject.statusCode).toBe(200);

      // And an approval on dates no locked month owns still works.
      const futureId = await seedLeaveRequest({
        dates: ['2026-12-10'],
        state: 'pending',
      });
      const futureApprove = await app.inject({
        method: 'POST',
        url: `/api/v1/attendance/leave/${futureId}/approve`,
        headers: ownerHeaders(),
      });
      expect(futureApprove.statusCode).toBe(200);
      expect(
        (JSON.parse(futureApprove.body) as { status: string }).status,
      ).toBe('approved');
    },
  );

  maybeIt(
    '23-7 — the attendance boundary: owned dates freeze, post-cut-off stay live',
    async () => {
      const correct = (workDate: string) =>
        app.inject({
          method: 'PUT',
          url: `/api/v1/attendance/corrections/${employeeA}/${workDate}`,
          headers: ownerHeaders(),
          payload: { status: 'absent', note: 'payroll lock boundary probe' },
        });

      // Oct 20 is on/before October's resolved cut-off and October is
      // locked — the correction is refused, naming the boundary. The
      // resolved cut-off here is 25: the 23-6 fixture base re-established
      // the Oct-1 row at fixed-26/cut-off 25 (the 23-4 leg's 22 was
      // overwritten), so the gate must name THAT number.
      const frozen = await correct('2026-10-20');
      expect(frozen.statusCode).toBe(409);
      expect(frozen.body).toContain('PAYROLL_MONTH_LOCKED');
      expect(frozen.body).toContain('day-25');

      // DELETE freezes identically through the same gate.
      const frozenDelete = await app.inject({
        method: 'DELETE',
        url: `/api/v1/attendance/corrections/${employeeA}/2026-10-20`,
        headers: ownerHeaders(),
      });
      expect(frozenDelete.statusCode).toBe(409);
      expect(frozenDelete.body).toContain('PAYROLL_MONTH_LOCKED');

      // Oct 27 is post-cut-off — owned by November's run, still editable
      // while November is unlocked.
      const live = await correct('2026-10-27');
      expect(live.statusCode).toBe(200);

      // November's run consumes the Oct-27 day (prior-period LOP) and
      // completes even with October locked.
      const nov = await app.inject({
        method: 'POST',
        url: runsUrl,
        headers: ownerHeaders(),
        payload: { month: '2026-11' },
      });
      expect(nov.statusCode).toBe(202);
      const novId = (JSON.parse(nov.body) as { id: string }).id;
      expect((await awaitRun(novId))['status']).toBe('completed');

      // November locks; now it owns Oct 27 permanently.
      const novLock = await app.inject({
        method: 'POST',
        url: '/api/v1/payroll/months/2026-11/lock',
        headers: ownerHeaders(),
      });
      expect(novLock.statusCode).toBe(200);

      const nowFrozen = await correct('2026-10-27');
      expect(nowFrozen.statusCode).toBe(409);
      expect(nowFrozen.body).toContain('PAYROLL_MONTH_LOCKED');
      expect(nowFrozen.body).toContain(
        '2026-11 is locked for payroll and owns 2026-10-27',
      );

      // November's own pre-cut-off dates freeze with it.
      const ownFrozen = await correct('2026-11-10');
      expect(ownFrozen.statusCode).toBe(409);
      expect(ownFrozen.body).toContain('2026-11 is locked');

      // DELETE freezes identically — a removal is an edit of final payslip
      // input too, through the same gate.
      const frozenDeleteOwned = await app.inject({
        method: 'DELETE',
        url: `/api/v1/attendance/corrections/${employeeA}/2026-10-27`,
        headers: ownerHeaders(),
      });
      expect(frozenDeleteOwned.statusCode).toBe(409);
      expect(frozenDeleteOwned.body).toContain('PAYROLL_MONTH_LOCKED');
    },
  );

  maybeIt(
    '23-9 — a locked month refuses staging, and applied lines are immutable',
    async () => {
      const url = '/api/v1/payroll/off-cycle-lines';
      const memberId = await membershipIdOf(employeeA);

      // October locked (23-7): staging against it is the 409 with the
      // remedy copy, no row.
      const locked = await app.inject({
        method: 'POST',
        url,
        headers: ownerHeaders(),
        payload: {
          membershipId: memberId,
          month: '2026-10',
          label: 'Post-lock payout',
          amount: 1000,
        },
      });
      expect(locked.statusCode).toBe(409);
      expect(
        (JSON.parse(locked.body) as { error_code: string })['error_code'],
      ).toBe('PAYROLL_MONTH_LOCKED');

      // Every line this block staged is applied — an edit answers the
      // immutable-state refusal, not a silent money rewrite.
      const applied = await app.inject({
        method: 'PATCH',
        url: `${url}/${offcycle.bonusLineId}`,
        headers: ownerHeaders(),
        payload: { amount: 999 },
      });
      expect(applied.statusCode).toBe(422);
      expect(applied.body).toContain('already sits on');
      const { rows: still } = await pool.query<{ amount: string }>(
        `select amount::text as amount from public.payroll_off_cycle_lines
          where id = $1`,
        [offcycle.bonusLineId],
      );
      expect(still[0]['amount']).toBe('5000.00');
    },
  );

  maybeIt(
    '23-9 — re-typing a leave on a locked month’s dates is frozen: 409, post-cut-off stays live, a no-op audits nothing',
    async () => {
      const typeUrl = (requestId: string) =>
        `/api/v1/attendance/leave/${requestId}/type`;
      // The frozen marking rides the journey's unpaid type (earned, flipped
      // by the values-PATCH leg); the re-type target is sick — any enabled
      // fixed type works, the answer asserts against its CURRENT marking.
      const unpaidTypeId = unpaidLeave.id;
      const retargetId = casualLeave.id;

      // A frozen pair: an approved unpaid day INSIDE October's owned window
      // (the marking a locked month's run consumed).
      const frozenId = await seedLeaveRequest({
        dates: ['2026-10-20'],
        state: 'approved',
        leaveTypeId: unpaidTypeId,
      });
      const frozen = await app.inject({
        method: 'PATCH',
        url: typeUrl(frozenId),
        headers: ownerHeaders(),
        payload: { leaveTypeId: retargetId },
      });
      expect(frozen.statusCode).toBe(409);
      expect(frozen.body).toContain('PAYROLL_MONTH_LOCKED');
      expect(frozen.body).toContain('no longer be retyped');
      // Nothing moved.
      const { rows: frozenRow } = await pool.query<{ leave_type_id: string }>(
        `select leave_type_id from public.leave_requests where id = $1`,
        [frozenId],
      );
      expect(frozenRow[0]['leave_type_id']).toBe(unpaidTypeId);

      // A live pair: dates no locked month owns — past November's cut-off
      // they belong to December, which never locked.
      const liveId = await seedLeaveRequest({
        dates: ['2026-11-27', '2026-11-28'],
        state: 'approved',
        leaveTypeId: unpaidTypeId,
        part: 'second_half',
      });
      const live = await app.inject({
        method: 'PATCH',
        url: typeUrl(liveId),
        headers: ownerHeaders(),
        payload: { leaveTypeId: retargetId },
      });
      expect(live.statusCode).toBe(200);
      // The catalog is mutable config (the 23-2 legs flip paid flags) —
      // assert the answer against the target type's CURRENT marking.
      const { rows: casualNow } = await pool.query<{ paid: boolean }>(
        `select paid from public.leave_types where id = $1`,
        [retargetId],
      );
      expect(JSON.parse(live.body)).toMatchObject({
        leaveTypeId: retargetId,
        paid: casualNow[0]['paid'],
      });

      // A no-op re-type (same type) answers 200 and audits nothing.
      const { rows: auditBefore } = await pool.query<{ n: number }>(
        `select count(*)::int as n from public.audit_log
          where tenant_id = $1 and action = 'leave.request_typed'`,
        [tenant],
      );
      const noop = await app.inject({
        method: 'PATCH',
        url: typeUrl(liveId),
        headers: ownerHeaders(),
        payload: { leaveTypeId: retargetId },
      });
      expect(noop.statusCode).toBe(200);
      const { rows: auditAfter } = await pool.query<{ n: number }>(
        `select count(*)::int as n from public.audit_log
          where tenant_id = $1 and action = 'leave.request_typed'`,
        [tenant],
      );
      expect(auditAfter[0]['n']).toBe(auditBefore[0]['n']);

      // Restore the live pair to unpaid so it never feeds a future run's
      // LOP differently than the leave-type catalog says.
      const restore = await app.inject({
        method: 'PATCH',
        url: typeUrl(liveId),
        headers: ownerHeaders(),
        payload: { leaveTypeId: unpaidTypeId },
      });
      expect(restore.statusCode).toBe(200);
    },
  );

  maybeIt(
    '23-7 — the audit trail reads back newest-first, payroll-scoped, tenant-scoped',
    async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/payroll/audit',
        headers: ownerHeaders(),
      });
      expect(res.statusCode).toBe(200);
      const entries = JSON.parse(res.body) as Array<{
        id: string;
        createdAt: string;
        actorId: string;
        action: string;
        targetUserId: string | null;
        details: Record<string, unknown>;
      }>;
      expect(entries.length).toBeGreaterThan(0);
      // Only payroll actions, newest first.
      for (const entry of entries) {
        expect(entry.action).toMatch(/^payroll\./);
      }
      for (let i = 1; i < entries.length; i += 1) {
        expect(
          new Date(entries[i - 1].createdAt).getTime(),
        ).toBeGreaterThanOrEqual(new Date(entries[i].createdAt).getTime());
      }
      // The newest payroll write is the November lock; both locks are here.
      expect(entries[0]['action']).toBe('payroll.month_locked');
      const months = entries
        .filter((e) => e.action === 'payroll.month_locked')
        .map((e) => e.details['month']);
      expect(months).toEqual(expect.arrayContaining(['2026-10', '2026-11']));
      expect(await payrollAuditCount('payroll.month_locked')).toBe(2);
      expect(
        entries
          .filter((e) => e.action === 'payroll.month_locked')
          .every((e) => e.actorId === owner),
      ).toBe(true);

      // The run's completion entries carry the ENQUEUING owner as actor
      // (23-8 review fold): the worker wrote them from the run row's
      // initiated_by, never a worker-null actor. The read surface is capped
      // at 100 rows and run_completed is the OLDEST payroll action, so the
      // DB count is the durable existence witness (this suite only grows);
      // the actor check holds for whatever entries the window returns.
      expect(await payrollAuditCount('payroll.run_completed')).toBeGreaterThan(
        0,
      );
      const runDone = entries.filter(
        (e) => e.action === 'payroll.run_completed',
      );
      expect(runDone.every((e) => e.actorId === owner)).toBe(true);
      // The actor pin is durable too: zero run_completed rows with a
      // null or non-owner actor, regardless of the read window.
      const { rows: badActorRows } = await pool.query<{ n: number }>(
        `select count(*)::int as n from public.audit_log
          where tenant_id = $1 and action = 'payroll.run_completed'
            and (actor_user_id is null or actor_user_id <> $2)`,
        [tenant, owner],
      );
      expect(badActorRows[0].n).toBe(0);

      // Another company's trail carries none of this company's locks.
      const foreign = await app.inject({
        method: 'GET',
        url: '/api/v1/payroll/audit',
        headers: { authorization: `Bearer ${bearerFor(otherOwner)}` },
      });
      expect(foreign.statusCode).toBe(200);
      const foreignEntries = JSON.parse(foreign.body) as Array<{
        action: string;
        details: Record<string, unknown>;
      }>;
      // The whole payroll scope is tenant-scoped, not just the locks: zero
      // of this company's rows leak across the tenant line. The stranger
      // carries only the rows their OWN legs wrote — two calendar saves
      // (the 23-4 cross-tenant revisions) and the zero-employee run — so
      // anything outside that set is a leak.
      expect(
        foreignEntries.some((e) => e.action === 'payroll.month_locked'),
      ).toBe(false);
      for (const entry of foreignEntries.filter((e) =>
        e.action.startsWith('payroll.'),
      )) {
        expect(['payroll.calendar_saved', 'payroll.run_completed']).toContain(
          entry.action,
        );
        if (entry.action === 'payroll.run_completed') {
          expect(entry.details['payslips']).toBe(0);
        }
      }

      // An employee token is 403 on the trail.
      const forbidden = await app.inject({
        method: 'GET',
        url: '/api/v1/payroll/audit',
        headers: { authorization: `Bearer ${bearerFor(employeeA)}` },
      });
      expect(forbidden.statusCode).toBe(403);
    },
  );

  // ------------------------------------------------------------- 23-8 legs
  // The payslip surface (CAP-7): the admin's snapshot read, the payslip PDF
  // through the REAL report pipeline (in-process worker → pdfmake → R2 →
  // presigned URL), the regeneration semantics, and the employee's
  // locked-only /me routes. The PDF-bearing legs are additionally gated on
  // real R2 credentials (pdfMaybeIt — jest.env.setup.ts stubs would only die
  // at the R2 edge mid-run); the snapshot read runs on the real DB alone.

  const payslipsUrl = '/api/v1/payroll/payslips';

  /** The payslip view as the API answers it (the fields these legs assert). */
  type PayslipApiRow = {
    id: string;
    membershipId: string;
    month: string;
    slipNumber: string;
    employeeCode: string;
    pan: string | null;
    establishmentName: string | null;
    establishmentAddress: string | null;
    wagePeriodStart: string | null;
    wagePeriodEnd: string | null;
    divisorConvention: string;
    cutoffDay: number;
    payDate: number;
    payableDays: number;
    lopDays: number;
    paidDays: number;
    daysWorked: number | null;
    netWages: number;
    earningLines: Array<{ name: string; amount: number }>;
    deductionLines: Array<{ source: string; amount: number }>;
    leaveBalances: Array<{
      code: string;
      name: string;
      accrued: number;
      availed: number;
      carryForward: number;
      remaining: number;
    }>;
    pdf: { status: string; url?: string };
  };

  /** A membership id by user — the payslip-PDF POST routes key on it. */
  async function membershipIdOf(userId: string): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `select id from public.memberships
        where tenant_id = $1 and user_id = $2 limit 1`,
      [tenant, userId],
    );
    if (!rows[0]) {
      throw new Error(`no membership for ${userId}`);
    }
    return rows[0].id;
  }

  /** One report request, polled to a terminal status straight from the DB. */
  async function awaitReportRequest(requestId: string): Promise<{
    status: string;
    errorCode: string | null;
    r2Key: string | null;
  }> {
    const deadline = Date.now() + 90_000;
    for (;;) {
      const { rows } = await pool.query<{
        status: string;
        error_code: string | null;
        r2_key: string | null;
      }>(
        `select status::text as status, error_code, r2_key
           from public.report_requests where id = $1`,
        [requestId],
      );
      const row = rows[0];
      if (!row) {
        throw new Error(`report request ${requestId} vanished`);
      }
      if (row.status === 'ready' || row.status === 'failed') {
        return {
          status: row.status,
          errorCode: row.error_code,
          r2Key: row.r2_key,
        };
      }
      if (Date.now() > deadline) {
        throw new Error(`report ${requestId} stuck at ${row.status}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }

  /** Polls the admin list until one employee's row carries a PDF url. */
  async function awaitPayslipPdfUrl(
    month: string,
    employeeCode: string,
  ): Promise<string> {
    const deadline = Date.now() + 60_000;
    for (;;) {
      const res = await app.inject({
        method: 'GET',
        url: `${payslipsUrl}?month=${month}`,
        headers: ownerHeaders(),
      });
      expect(res.statusCode).toBe(200);
      const row = (JSON.parse(res.body) as PayslipApiRow[]).find(
        (r) => r.employeeCode === employeeCode,
      );
      if (row?.pdf?.url) {
        return row.pdf.url;
      }
      if (Date.now() > deadline) {
        throw new Error(`pdf url never appeared for ${employeeCode}/${month}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }

  maybeIt(
    '23-8 — the admin snapshot read: the Form V field set, slip-number order, days worked',
    async () => {
      const res = await app.inject({
        method: 'GET',
        url: `${payslipsUrl}?month=2026-10`,
        headers: ownerHeaders(),
      });
      expect(res.statusCode).toBe(200);
      const rows = JSON.parse(res.body) as PayslipApiRow[];

      // Slip-number order, and one live row per employee (the fixture's six).
      const codes = rows.map((r) => r.employeeCode);
      expect([...codes].sort()).toEqual(codes);
      expect(codes).toEqual([
        'EMP-001',
        'EMP-010',
        'EMP-011',
        'EMP-012',
        'EMP-013',
        'EMP-014',
      ]);

      // Employee A's row: the Form V field set verbatim (the fixture's
      // employment data), the establishment fields off the tenant, the
      // attendance buckets (LOP 3.5 — the 23-9 block restored the corrected
      // half-day away), and the Form V "days worked" bucket (present days
      // over the kept payable dates Oct 1–26; weekly offs and leave days
      // contribute 0). The money columns ride the 23-9 D+bonus state.
      const a = rows.find((r) => r.employeeCode === 'EMP-001')!;
      const { rows: tenantRow } = await pool.query<{
        company_name: string | null;
        address: string | null;
      }>(`select company_name, address from public.tenants where id = $1`, [
        tenant,
      ]);
      expect(a).toMatchObject({
        employeeCode: 'EMP-001',
        pan: 'ABCPE1234F',
        establishmentName: tenantRow[0].company_name,
        establishmentAddress: tenantRow[0].address,
        wagePeriodStart: '2026-10-01',
        wagePeriodEnd: '2026-10-31',
        divisorConvention: 'fixed-26',
        cutoffDay: 25,
        payDate: 1,
        payableDays: 26,
        lopDays: 3.5,
        paidDays: 22.5,
        daysWorked: 16,
        netWages: 14615.38,
      });
      expect(a.earningLines).toEqual([
        { name: 'Basic', amount: 17307.69 },
        { name: 'House Rent', amount: 6923.08 },
        { name: 'Off-cycle: Festival bonus', amount: 5000 },
      ]);
      expect(a.deductionLines).toEqual(
        expect.arrayContaining([
          { source: 'pf_employee', amount: 2042.52 },
          { source: 'head:Professional Tax', amount: 196.69 },
        ]),
      );

      // A month's worth of requests touches nothing: a never-requested
      // payslip answers pdf 'none' without erroring.
      expect(rows.find((r) => r.employeeCode === 'EMP-013')!.pdf).toEqual({
        status: 'none',
      });

      // The wire contract: month must be a real month.
      const bad = await app.inject({
        method: 'GET',
        url: `${payslipsUrl}?month=october`,
        headers: ownerHeaders(),
      });
      expect(bad.statusCode).toBe(422);
      expect(bad.body).toContain('YYYY-MM');
    },
  );

  pdfMaybeIt(
    '23-8 — the payslip PDF end to end, then regeneration kills the superseded artifact',
    async () => {
      const membershipA = await membershipIdOf(employeeA);
      const before = await payslipOf(employeeA, '2026-09');
      const oldSlipId = String(before['id']);
      const oldSlipNumber = String(before['slip_number']);

      // -- the queue pause: the fence against every other worker ----------
      // (the deployed one polls this same table; a claim race with it was
      // the flake). The API surface itself is under test here too: forever,
      // timed, its validation bounds, and the status read.
      const pauseBody = (res: { body: string }) =>
        JSON.parse(res.body) as { paused: boolean; pausedUntil: string | null };
      const forever = await app.inject({
        method: 'POST',
        url: '/api/v1/reports/queue/pause',
        headers: ownerHeaders(),
        payload: {},
      });
      expect(forever.statusCode).toBe(200);
      // toMatchObject: the response carries the panel's full state (who
      // paused it, when) — only the pause contract fields are pinned here.
      expect(pauseBody(forever)).toMatchObject({
        paused: true,
        pausedUntil: null,
      });
      // The timed bounds: minutes must be an int in 1–1440.
      const zero = await app.inject({
        method: 'POST',
        url: '/api/v1/reports/queue/pause',
        headers: ownerHeaders(),
        payload: { minutes: 0 },
      });
      expect(zero.statusCode).toBe(422);
      const tooBig = await app.inject({
        method: 'POST',
        url: '/api/v1/reports/queue/pause',
        headers: ownerHeaders(),
        payload: { minutes: 1441 },
      });
      expect(tooBig.statusCode).toBe(422);
      const resume = await app.inject({
        method: 'POST',
        url: '/api/v1/reports/queue/resume',
        headers: ownerHeaders(),
      });
      expect(resume.statusCode).toBe(200);
      expect(pauseBody(resume)).toMatchObject({
        paused: false,
        pausedUntil: null,
      });
      // The fence the rest of the run lives under: a day-long pause. The
      // pause self-expires even if this run dies mid-way.
      const fence = await app.inject({
        method: 'POST',
        url: '/api/v1/reports/queue/pause',
        headers: ownerHeaders(),
        payload: { minutes: 1440 },
      });
      expect(fence.statusCode).toBe(200);
      const fenced = pauseBody(fence);
      expect(fenced.paused).toBe(true);
      expect(fenced.pausedUntil).toBeTruthy();
      const status = await app.inject({
        method: 'GET',
        url: '/api/v1/reports/queue/status',
        headers: ownerHeaders(),
      });
      expect(status.statusCode).toBe(200);
      expect(pauseBody(status)).toMatchObject({
        paused: true,
        pausedUntil: fenced.pausedUntil,
      });

      // -- the admin queues the PDF; the double-tap reuses the request ----
      const post = () =>
        app.inject({
          method: 'POST',
          url: `${payslipsUrl}/${membershipA}/2026-09/pdf`,
          headers: ownerHeaders(),
        });
      const first = await post();
      expect(first.statusCode).toBe(201);
      const req1 = JSON.parse(first.body) as {
        id: string;
        status: string;
        createdAt: string;
      };
      expect(req1.status).toBe('queued');
      const repeat = await post();
      expect(repeat.statusCode).toBe(201);
      expect((JSON.parse(repeat.body) as { id: string }).id).toBe(req1.id);

      // The generic reports history renders the payslip request sparse but
      // well-formed — no range, no counts, never `undefined`.
      const history = await app.inject({
        method: 'GET',
        url: '/api/v1/reports',
        headers: ownerHeaders(),
      });
      expect(history.statusCode).toBe(200);
      const historyRows = (
        JSON.parse(history.body) as {
          data: Array<{
            reportType: string;
            range: { startDate: string | null; endDate: string | null };
            technicianCount: number | null;
            officeCount: number | null;
            status: string;
          }>;
        }
      ).data;
      const payslipHistory = historyRows.filter(
        (r) => r.reportType === 'payslip',
      );
      expect(payslipHistory.length).toBeGreaterThan(0);
      for (const row of payslipHistory) {
        expect(row.range).toEqual({ startDate: null, endDate: null });
        expect(row.technicianCount).toBeNull();
        expect(row.officeCount).toBeNull();
        // The transient status is NOT asserted: the in-process worker can
        // claim (and finish) a request between the POST above and this GET,
        // so a status pin here is a timing bet, not a contract. req1's
        // queued state was already asserted on the POST response.
      }

      // -- the worker renders, uploads, stamps; the URL serves the PDF ----
      // (errorCode rides along so a failure names its cause, not just its state)
      expect(await awaitReportRequest(req1.id)).toMatchObject({
        status: 'ready',
        errorCode: null,
      });
      const pdfUrl = await awaitPayslipPdfUrl('2026-09', 'EMP-001');
      const pdfRes = await fetch(pdfUrl);
      expect(pdfRes.status).toBe(200);
      expect(pdfRes.headers.get('content-type')).toContain('application/pdf');
      const bytes = Buffer.from(await pdfRes.arrayBuffer());
      expect(bytes.subarray(0, 5).toString('ascii')).toBe('%PDF-');

      // -- the re-run: destroy and replace, fresh slip number -------------
      const rerun = await app.inject({
        method: 'POST',
        url: runsUrl,
        headers: ownerHeaders(),
        payload: { month: '2026-09' },
      });
      expect(rerun.statusCode).toBe(202);
      const rerunId = (JSON.parse(rerun.body) as { id: string }).id;
      expect((await awaitRun(rerunId))['status']).toBe('completed');

      const { rows: gone } = await pool.query(
        `select 1 from public.payroll_payslips where id = $1`,
        [oldSlipId],
      );
      expect(gone).toHaveLength(0);
      const after = await payslipOf(employeeA, '2026-09');
      const newSlipNumber = String(after['slip_number']);
      expect(newSlipNumber).not.toBe(oldSlipNumber);
      expect(newSlipNumber).toMatch(/^PS-2026-09-\d{4}$/);
      expect(Number(newSlipNumber.slice(-4))).toBeGreaterThan(
        Number(oldSlipNumber.slice(-4)),
      );

      // The superseded PDF's URL is dead NOW, not at the presign TTL.
      const dead = await fetch(pdfUrl);
      expect([403, 404]).toContain(dead.status);

      // The stale ready request never binds the new payslip row.
      const listAfter = await app.inject({
        method: 'GET',
        url: `${payslipsUrl}?month=2026-09`,
        headers: ownerHeaders(),
      });
      const rowsAfter = JSON.parse(listAfter.body) as PayslipApiRow[];
      expect(rowsAfter.find((r) => r.employeeCode === 'EMP-001')!.pdf).toEqual({
        status: 'none',
      });

      // -- a fresh attempt lands on the live row and completes ------------
      const retry = await post();
      expect(retry.statusCode).toBe(201);
      const req3 = JSON.parse(retry.body) as { id: string };
      expect(req3.id).not.toBe(req1.id);
      expect((await awaitReportRequest(req3.id)).status).toBe('ready');
    },
  );

  pdfMaybeIt(
    '23-8 — a superseded mid-generation request fails cleanly and never blocks a re-request',
    async () => {
      const membershipA = await membershipIdOf(employeeA);
      const live = await payslipOf(employeeA, '2026-09');
      const liveId = String(live['id']);

      // Stage an in-flight request against the row the re-run will destroy:
      // `generating` with a live lease is invisible to the worker until we
      // hand the lease back, so the staging is deterministic, not a race.
      const stagedId = randomUUID();
      must(
        await admin.from('report_requests').insert({
          id: stagedId,
          tenant_id: tenant,
          requested_by: employeeA,
          report_type: 'payslip',
          params: {
            month: '2026-09',
            membershipId: membershipA,
            payslipId: liveId,
          },
          status: 'generating',
          locked_until: new Date(Date.now() + 3_600_000).toISOString(),
        }),
      );

      const rerun = await app.inject({
        method: 'POST',
        url: runsUrl,
        headers: ownerHeaders(),
        payload: { month: '2026-09' },
      });
      expect(rerun.statusCode).toBe(202);
      const rerunId = (JSON.parse(rerun.body) as { id: string }).id;
      expect((await awaitRun(rerunId))['status']).toBe('completed');

      // Hand the lease back — the worker claims it, the fetch finds the row
      // destroyed, and the request fails with its clean error code.
      must(
        await admin
          .from('report_requests')
          .update({ status: 'queued', locked_until: null })
          .eq('id', stagedId),
      );
      const staged = await awaitReportRequest(stagedId);
      expect(staged.status).toBe('failed');
      expect(staged.errorCode).toBe('REPORT_GENERATION_FAILED');

      // The failed request is terminal for itself only: a fresh request for
      // the same employee + month dedupes nothing and completes.
      const fresh = await app.inject({
        method: 'POST',
        url: `${payslipsUrl}/${membershipA}/2026-09/pdf`,
        headers: ownerHeaders(),
      });
      expect(fresh.statusCode).toBe(201);
      const freshId = (JSON.parse(fresh.body) as { id: string }).id;
      expect(freshId).not.toBe(stagedId);
      expect(await awaitReportRequest(freshId)).toMatchObject({
        status: 'ready',
        errorCode: null,
      });
    },
  );

  pdfMaybeIt(
    '23-8 — the employee surface: locked-only history, branched 404s, the self PDF',
    async () => {
      const employeeHeaders = () => ({
        authorization: `Bearer ${bearerFor(employeeA)}`,
      });

      // Locked-only history: September HAS a payslip but is unlocked — it
      // never leaks. October and November (locked) both appear, newest first.
      const history = await app.inject({
        method: 'GET',
        url: `${payslipsUrl}/me`,
        headers: employeeHeaders(),
      });
      expect(history.statusCode).toBe(200);
      const historyRows = JSON.parse(history.body) as PayslipApiRow[];
      expect(historyRows.map((r) => r.month)).toEqual(['2026-11', '2026-10']);
      expect(historyRows.find((r) => r.month === '2026-10')!.pdf.status).toBe(
        'none',
      );

      // The three branched 404s, each in its own plain-English words.
      const neverRan = await app.inject({
        method: 'GET',
        url: `${payslipsUrl}/me/2026-08`,
        headers: employeeHeaders(),
      });
      expect(neverRan.statusCode).toBe(404);
      expect(neverRan.body).toContain(
        "Payroll for 2026-08 hasn't been run for your company yet",
      );

      const unlocked = await app.inject({
        method: 'GET',
        url: `${payslipsUrl}/me/2026-09`,
        headers: employeeHeaders(),
      });
      expect(unlocked.statusCode).toBe(404);
      expect(unlocked.body).toContain("isn't available yet");
      expect(unlocked.body).toContain('once payroll locks the month');

      // Locked month, but memberE was never in that run's population.
      const noPayslip = await app.inject({
        method: 'GET',
        url: `${payslipsUrl}/me/2026-10`,
        headers: { authorization: `Bearer ${bearerFor(memberE)}` },
      });
      expect(noPayslip.statusCode).toBe(404);
      expect(noPayslip.body).toContain(
        'There is no payslip for you in 2026-10',
      );

      // A bad month is the wire 422.
      const badMonth = await app.inject({
        method: 'GET',
        url: `${payslipsUrl}/me/october`,
        headers: employeeHeaders(),
      });
      expect(badMonth.statusCode).toBe(422);
      expect(badMonth.body).toContain('YYYY-MM');

      // The admin surface stays admin-only: 403 on both the list and the
      // on-behalf PDF POST — and the queue pause is not an employee lever.
      const adminList = await app.inject({
        method: 'GET',
        url: `${payslipsUrl}?month=2026-10`,
        headers: employeeHeaders(),
      });
      expect(adminList.statusCode).toBe(403);
      const membershipA = await membershipIdOf(employeeA);
      const adminPost = await app.inject({
        method: 'POST',
        url: `${payslipsUrl}/${membershipA}/2026-10/pdf`,
        headers: employeeHeaders(),
      });
      expect(adminPost.statusCode).toBe(403);
      const employeePause = await app.inject({
        method: 'POST',
        url: '/api/v1/reports/queue/pause',
        headers: employeeHeaders(),
        payload: {},
      });
      expect(employeePause.statusCode).toBe(403);

      // The employee-retry cycle (plan leg 5): an employee-owned request
      // that FAILED is terminal for itself only. The employee re-requests
      // through their own route and a fresh attempt lands and completes.
      // (Staged deterministically — the same insert idiom as the leg-5
      // supersession staging; on the locked October month a real failure
      // cannot be manufactured, the row is never destroyed.)
      const liveRow = await payslipOf(employeeA, '2026-10');
      const octPayslipId = String(liveRow['id']);
      const failedId = randomUUID();
      must(
        await admin.from('report_requests').insert({
          id: failedId,
          tenant_id: tenant,
          requested_by: employeeA,
          report_type: 'payslip',
          params: {
            month: '2026-10',
            membershipId: membershipA,
            payslipId: octPayslipId,
          },
          status: 'failed',
          error_code: 'REPORT_GENERATION_FAILED',
          completed_at: new Date().toISOString(),
        }),
      );

      // The self PDF: queued through the idempotent route, a duplicate key
      // replays the same request, the worker renders it, and the /me read
      // carries the download URL that serves real PDF bytes.
      const key = randomUUID();
      const selfPost = () =>
        app.inject({
          method: 'POST',
          url: `${payslipsUrl}/me/2026-10/pdf`,
          headers: { ...employeeHeaders(), 'x-idempotency-key': key },
        });
      const selfReq = await selfPost();
      expect(selfReq.statusCode).toBe(201);
      const selfId = (JSON.parse(selfReq.body) as { id: string }).id;
      // The failed request did not block the employee's re-request: a fresh
      // row, never a reuse of the failed one.
      expect(selfId).not.toBe(failedId);
      const replay = await selfPost();
      expect(replay.statusCode).toBe(201);
      expect((JSON.parse(replay.body) as { id: string }).id).toBe(selfId);

      expect(await awaitReportRequest(selfId)).toMatchObject({
        status: 'ready',
        errorCode: null,
      });
      const slip = await app.inject({
        method: 'GET',
        url: `${payslipsUrl}/me/2026-10`,
        headers: employeeHeaders(),
      });
      expect(slip.statusCode).toBe(200);
      const view = JSON.parse(slip.body) as PayslipApiRow;
      // 23-13: the frozen leave-balance snapshot, captured as of the
      // pay-period's last day (Oct 31) — hard numbers, because the capture
      // anchors: the fixture's consumption to that day (Oct 6-7 retyped to
      // bereavement, the Oct 12 half and the Oct 27 prior-period day on
      // earned, Oct 13-15 on sick — the 23-8 PDF legs re-run October, so
      // the re-capture already saw G's prior-period day), the grant still
      // 0, and the PDF renders exactly this section (name-ordered rows).
      expect(view.leaveBalances).toEqual([
        {
          code: 'bereavement',
          name: 'Bereavement',
          accrued: 0,
          availed: 2,
          carryForward: 0,
          remaining: -2,
        },
        {
          code: 'earned',
          name: 'Earned Leave',
          accrued: 2,
          availed: 1.5,
          carryForward: 0,
          remaining: 0.5,
        },
        {
          code: 'sick',
          name: 'Sick Leave',
          accrued: 1,
          availed: 3,
          carryForward: 0,
          remaining: -2,
        },
      ]);
      expect(view.pdf.status).toBe('ready');
      expect(view.pdf.url).toBeTruthy();
      const pdfRes = await fetch(view.pdf.url as string);
      expect(pdfRes.status).toBe(200);
      expect(
        Buffer.from(await pdfRes.arrayBuffer())
          .subarray(0, 5)
          .toString('ascii'),
      ).toBe('%PDF-');

      // And the history carries the same ready PDF for October.
      const historyAfter = await app.inject({
        method: 'GET',
        url: `${payslipsUrl}/me`,
        headers: employeeHeaders(),
      });
      const historyAfterRows = JSON.parse(historyAfter.body) as PayslipApiRow[];
      expect(
        historyAfterRows.find((r) => r.month === '2026-10')!.pdf.status,
      ).toBe('ready');

      // Cross-tenant: the stranger company's admin reads zero of ours.
      const stranger = await app.inject({
        method: 'GET',
        url: `${payslipsUrl}?month=2026-10`,
        headers: { authorization: `Bearer ${bearerFor(otherOwner)}` },
      });
      expect(stranger.statusCode).toBe(200);
      expect(JSON.parse(stranger.body)).toEqual([]);

      // The run is done with the queue — lift the fence and prove it lifts.
      const lifted = await app.inject({
        method: 'POST',
        url: '/api/v1/reports/queue/resume',
        headers: ownerHeaders(),
      });
      expect(lifted.statusCode).toBe(200);
      expect(JSON.parse(lifted.body)).toMatchObject({
        paused: false,
        pausedUntil: null,
      });
    },
  );

  // The 23-13 balance legs anchor their applies and consumption to the
  // CURRENT financial year (December 2026 / 2027 dates read through
  // fyOf(today)). Once FY2026 ends — April 1, 2027 — the current-FY read
  // no longer buckets those dates and the legs would fail confusingly.
  // They retire LOUDLY (the IS_REAL_R2 idiom) instead; re-derive them
  // against the new FY when the sprint touches this story again.
  const balanceLegsActive = (() => {
    const now = new Date();
    return now.getTime() < Date.UTC(2027, 3, 1);
  })();
  const maybeItFy = balanceLegsActive ? maybeIt : it.skip;
  if (!balanceLegsActive) {
    console.warn(
      '23-13 balance legs SKIPPED — the journey ran after FY2026; re-derive them against the new FY',
    );
  }

  // ---------------------------------------------------------- 23-13 legs
  // The earned-leave accrual program: the derived balances, the apply-time
  // check, the manual credits, the CF chain, and the frozen payslip
  // section (pinned up in the 23-8 employee leg). The journey runs at the
  // real date, so every run-date-dependent number is computed in-leg from
  // the shipped math — nothing here hardcodes a run date; the frozen
  // October snapshot pins HARD numbers because the capture anchors at Oct
  // 31. All applies land in December 2026 or 2027: September and November
  // are locked months by now, and a locked date refuses any apply.
  // November's run is the last one before these legs — the credit POSTs
  // below never reach a frozen snapshot.

  const balancesUrlOf = (employeeId: string) =>
    `/api/v1/attendance/leave/${employeeId}/balances`;
  const creditsUrl = '/api/v1/attendance/leave/credits';
  const employeeHeaders = () => ({
    authorization: `Bearer ${bearerFor(employeeA)}`,
  });

  interface BalanceApiRow {
    typeId: string;
    code: string;
    name: string;
    accrualMode: string;
    accrualDays: number;
    paid: boolean;
    enabled: boolean;
    credits: number;
    accrued: number;
    carryForward: number;
    consumed: number;
    remaining: number;
  }

  async function readOwnBalances(): Promise<BalanceApiRow[]> {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/attendance/me/leave/balances',
      headers: employeeHeaders(),
    });
    expect(res.statusCode).toBe(200);
    return JSON.parse(res.body) as BalanceApiRow[];
  }

  async function readBalances(employeeId: string): Promise<BalanceApiRow[]> {
    const res = await app.inject({
      method: 'GET',
      url: balancesUrlOf(employeeId),
      headers: ownerHeaders(),
    });
    expect(res.statusCode).toBe(200);
    return JSON.parse(res.body) as BalanceApiRow[];
  }

  function balanceOf(rows: BalanceApiRow[], code: string): BalanceApiRow {
    const row = rows.find((r) => r.code === code);
    if (!row) throw new Error(`no balance row for ${code}`);
    return row;
  }

  async function postCredit(payload: {
    userId: string;
    leaveTypeId: string;
    year: number;
    days: number;
  }): Promise<number> {
    const res = await app.inject({
      method: 'POST',
      url: creditsUrl,
      headers: ownerHeaders(),
      payload,
    });
    return res.statusCode;
  }

  maybeIt(
    '23-13 — the employee catalog read: enabled types only, Comp-Off without a balance',
    async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/attendance/me/leave/types',
        headers: employeeHeaders(),
      });
      expect(res.statusCode).toBe(200);
      const rows = JSON.parse(res.body) as Array<{
        code: string | null;
        accrualMode: string | null;
        accrualDays: number;
        enabled: boolean;
      }>;
      // Every fixed type is visible to the employee — Comp-Off included
      // (the app renders "owner approves" from accrualMode none).
      expect(rows.map((r) => r.code).sort()).toEqual([
        'bereavement',
        'comp_off',
        'earned',
        'sick',
      ]);
      expect(rows.every((r) => r.enabled)).toBe(true);
      expect(rows.find((r) => r.code === 'comp_off')).toMatchObject({
        accrualMode: 'none',
      });
      // ...and the balances read EXCLUDES Comp-Off (nothing to derive).
      const balances = await readOwnBalances();
      expect(balances.map((r) => r.code).sort()).toEqual([
        'bereavement',
        'earned',
        'sick',
      ]);
    },
  );

  maybeItFy(
    '23-13 — the derived balances: both surfaces answer the same derivation',
    async () => {
      const mine = await readOwnBalances();
      const owned = await readBalances(employeeA);
      expect(mine).toEqual(owned);

      // The absolute accrual comes from the shipped math over the
      // employee's join date and the tenant-local today.
      const { rows } = await pool.query<{ join_date: string }>(
        `select join_date::text as join_date from public.memberships
          where tenant_id = $1 and user_id = $2`,
        [tenant, employeeA],
      );
      const joinDate = rows[0].join_date;
      const { rows: todayRows } = await pool.query<{ today: string }>(
        `select (now() at time zone $1)::date::text as today`,
        [TZ],
      );
      const today = todayRows[0].today;

      // The fixture's earned consumption to date: Oct 12 (half), Oct 20
      // (the 23-9 leg's frozen pair), Oct 27 (the November leg's
      // prior-period day) and the Nov 27-28 halves (the 23-9 live pair,
      // restored to earned) = 3.5. Oct 13-15 sit on sick; Oct 6-7 on
      // bereavement (the 23-6 retype).
      expect(balanceOf(mine, 'earned')).toMatchObject({
        accrualMode: 'monthly',
        accrualDays: 1,
        credits: 0,
        accrued: accruedMonthly(1, joinDate, fyOf(today), today),
        carryForward: 0,
        consumed: 3.5,
      });
      expect(balanceOf(mine, 'sick')).toMatchObject({
        accrualMode: 'monthly',
        accrualDays: 0.5,
        accrued: accruedMonthly(0.5, joinDate, fyOf(today), today),
        carryForward: 0,
        consumed: 3,
      });
      expect(balanceOf(mine, 'bereavement')).toMatchObject({
        accrualMode: 'annual',
        accrued: 0, // the grant is still 0 — the owner has not set it
        carryForward: 0,
        consumed: 2,
        remaining: -2,
      });
      // remaining = credits + accrued + carryForward - consumed, on every
      // row, on the rounded numbers.
      for (const row of mine) {
        expect(row.remaining).toBe(
          row.credits + row.accrued + row.carryForward - row.consumed,
        );
      }
    },
  );

  maybeIt(
    '23-13 — a foreign employee answers 404 without leaking',
    async () => {
      const res = await app.inject({
        method: 'GET',
        url: balancesUrlOf(randomUUID()),
        headers: ownerHeaders(),
      });
      expect(res.statusCode).toBe(404);
      expect((JSON.parse(res.body) as { error_code: string }).error_code).toBe(
        'RESOURCE_NOT_FOUND',
      );
    },
  );

  maybeItFy(
    '23-13 — the apply-time check: a half consumes 0.5, the refusal carries the numbers, the allow path escapes',
    async () => {
      // Calibrate the earned balance DOWN to exactly 0.5 with one negative
      // credit on the current FY — a date-proof setup (the balance's size
      // otherwise depends on today's month). The credit only moves
      // credits, so remaining moves 1:1 with it.
      const before = balanceOf(await readBalances(employeeA), 'earned');
      const { rows: todayRows } = await pool.query<{ today: string }>(
        `select (now() at time zone $1)::date::text as today`,
        [TZ],
      );
      const fy = fyOf(todayRows[0].today);
      const calibration = before.remaining - 0.5;
      expect(
        await postCredit({
          userId: employeeA,
          leaveTypeId: unpaidLeave.id,
          year: fy,
          days: -calibration,
        }),
      ).toBe(201);
      const zeroed = balanceOf(await readBalances(employeeA), 'earned');
      expect(zeroed.remaining).toBe(0.5);

      // A HALF day fits exactly: it consumes 0.5 — pending days debit
      // immediately, no approval needed.
      const half = await app.inject({
        method: 'POST',
        url: '/api/v1/attendance/me/leave',
        headers: { ...employeeHeaders(), 'x-idempotency-key': randomUUID() },
        payload: {
          startDate: '2026-12-01',
          endDate: '2026-12-01',
          part: 'first_half',
          reason: 'journey half',
          leaveTypeId: unpaidLeave.id,
        },
      });
      expect(half.statusCode).toBe(201);
      const afterHalf = balanceOf(await readBalances(employeeA), 'earned');
      expect(afterHalf.consumed).toBe(zeroed.consumed + 0.5);
      expect(afterHalf.remaining).toBe(0);

      // A FULL day cannot fit: 422 with both numbers in the message.
      const refused = await app.inject({
        method: 'POST',
        url: '/api/v1/attendance/me/leave',
        headers: { ...employeeHeaders(), 'x-idempotency-key': randomUUID() },
        payload: {
          startDate: '2026-12-02',
          endDate: '2026-12-02',
          reason: 'journey over',
          leaveTypeId: unpaidLeave.id,
        },
      });
      expect(refused.statusCode).toBe(422);
      expect(
        (JSON.parse(refused.body) as { error_code: string }).error_code,
      ).toBe('LEAVE_INSUFFICIENT_BALANCE');
      const refusedBody = JSON.parse(refused.body) as { message: string };
      expect(refusedBody.message).toContain('you have 0 days left');
      expect(refusedBody.message).toContain('needs 1 day');

      // The escape hatch: the same apply succeeds once the type allows
      // over-balance — a negative remaining is allowed through.
      const allow = await app.inject({
        method: 'PATCH',
        url: `/api/v1/attendance/leave/types/${unpaidLeave.id}`,
        headers: ownerHeaders(),
        payload: { allowOverBalance: true },
      });
      expect(allow.statusCode).toBe(200);
      const escaped = await app.inject({
        method: 'POST',
        url: '/api/v1/attendance/me/leave',
        headers: { ...employeeHeaders(), 'x-idempotency-key': randomUUID() },
        payload: {
          startDate: '2026-12-02',
          endDate: '2026-12-02',
          reason: 'journey over',
          leaveTypeId: unpaidLeave.id,
        },
      });
      expect(escaped.statusCode).toBe(201);
      const afterEscape = balanceOf(await readBalances(employeeA), 'earned');
      expect(afterEscape.consumed).toBe(afterHalf.consumed + 1);
      expect(afterEscape.remaining).toBe(-1);
      const restore = await app.inject({
        method: 'PATCH',
        url: `/api/v1/attendance/leave/types/${unpaidLeave.id}`,
        headers: ownerHeaders(),
        payload: { allowOverBalance: false },
      });
      expect(restore.statusCode).toBe(200);
    },
  );

  maybeItFy(
    '23-13 — the carry-forward chain: manual credits, the floor at zero, freed days restore',
    async () => {
      // The chain needs an employee whose join PREDATES the FY boundary:
      // employeeA joined in FY2026, so no prior FY exists to carry from
      // (pinned on employeeA below). empJ joins May 2025 — FY2025.
      const empJ = randomUUID();
      must(
        await admin.from('users').insert({
          id: empJ,
          country_code: '+91',
          phone_number: `9${Date.now()}`.slice(0, 10),
          name: 'payroll journey early joiner',
        }),
      );
      must(
        await admin.from('memberships').insert({
          user_id: empJ,
          tenant_id: tenant,
          role: 'employee',
          status: 'active',
          employee_code: 'EMP-018',
          join_date: '2025-05-01',
        }),
      );

      // Twelve approved FY2025 day rows on earned (seeded directly — the
      // apply window rules are 17-1's, not this pin's). The tenant's
      // Sunday default only starts 2026-09-01, so every 2025 day works.
      await seedLeaveRequest({
        dates: [
          '2025-11-03',
          '2025-11-04',
          '2025-11-05',
          '2025-11-06',
          '2025-11-07',
          '2025-12-01',
          '2025-12-02',
          '2025-12-03',
          '2026-01-05',
          '2026-01-06',
          '2026-02-02',
          '2026-02-03',
        ],
        state: 'approved',
        leaveTypeId: unpaidLeave.id,
        employeeId: empJ,
      });
      // Credit FY2025 with 5: unused = 5 credits + 11 full-FY accrual
      // (May..March) - 12 consumed = +4 → the chain carries 4 into the
      // current FY — and the 2025 credits never leak into the current
      // FY's own credits bucket.
      expect(
        await postCredit({
          userId: empJ,
          leaveTypeId: unpaidLeave.id,
          year: 2025,
          days: 5,
        }),
      ).toBe(201);
      const carried = balanceOf(await readBalances(empJ), 'earned');
      expect(carried.carryForward).toBe(4);
      expect(carried.credits).toBe(0); // year-scoped buckets
      const { rows: todayRowsJ } = await pool.query<{ today: string }>(
        `select (now() at time zone $1)::date::text as today`,
        [TZ],
      );
      expect(carried.accrued).toBe(
        accruedMonthly(
          1,
          '2025-05-01',
          fyOf(todayRowsJ[0].today),
          todayRowsJ[0].today,
        ),
      );

      // The FLOOR: over-consume the completed FY (12 more approved days)
      // and the unused goes NEGATIVE — it must NOT carry as debt.
      const overdraw = await seedLeaveRequest({
        dates: [
          '2026-01-07',
          '2026-01-08',
          '2026-01-09',
          '2026-02-04',
          '2026-02-05',
          '2026-02-06',
          '2026-02-09',
          '2026-02-10',
          '2026-03-02',
          '2026-03-03',
          '2026-03-04',
          '2026-03-05',
        ],
        state: 'approved',
        leaveTypeId: unpaidLeave.id,
        employeeId: empJ,
      });
      // unused = 5 + 11 - 24 = -8 → floored at 0.
      expect(balanceOf(await readBalances(empJ), 'earned').carryForward).toBe(
        0,
      );

      // More credits lift the completed FY back into the black: unused =
      // 30 + 11 - 24 = 17 → carries 17.
      expect(
        await postCredit({
          userId: empJ,
          leaveTypeId: unpaidLeave.id,
          year: 2025,
          days: 25,
        }),
      ).toBe(201);
      expect(balanceOf(await readBalances(empJ), 'earned').carryForward).toBe(
        17,
      );

      // Cancelling the overdraw frees its days (the legal freeing
      // transition — approved days never go straight to rejected):
      // unused = 30 + 11 - 12 = 29 — restored with zero extra code.
      await pool.query(
        `update public.leave_request_days
            set state = 'cancelled'
          where leave_request_id = $1 and state = 'approved'`,
        [overdraw],
      );
      expect(balanceOf(await readBalances(empJ), 'earned').carryForward).toBe(
        29,
      );

      // The annual grant NEVER carries — even with its own unused year.
      const bereavementId = (await leaveTypeRowByCode('bereavement'))[
        'id'
      ] as string;
      expect(
        await postCredit({
          userId: empJ,
          leaveTypeId: bereavementId,
          year: 2025,
          days: 3,
        }),
      ).toBe(201);
      expect(
        balanceOf(await readBalances(empJ), 'bereavement').carryForward,
      ).toBe(0);

      // And employeeA (joined in FY2026) has no prior FY to carry from.
      expect(
        balanceOf(await readBalances(employeeA), 'earned').carryForward,
      ).toBe(0);
    },
  );

  maybeIt(
    '23-13 — Comp-Off applies without a check; a disabled type refuses; its credits refuse',
    async () => {
      const compOffId = (await leaveTypeRowByCode('comp_off'))['id'] as string;
      // Comp-Off: no accrual, no balance check — any day, owner approves.
      const compOff = await app.inject({
        method: 'POST',
        url: '/api/v1/attendance/me/leave',
        headers: { ...employeeHeaders(), 'x-idempotency-key': randomUUID() },
        payload: {
          startDate: '2026-12-03',
          endDate: '2026-12-03',
          reason: 'journey comp-off',
          leaveTypeId: compOffId,
        },
      });
      expect(compOff.statusCode).toBe(201);

      // A credit onto Comp-Off is invisible dead data — refused.
      const deadCredit = await app.inject({
        method: 'POST',
        url: creditsUrl,
        headers: ownerHeaders(),
        payload: {
          userId: employeeA,
          leaveTypeId: compOffId,
          year: 2026,
          days: 1,
        },
      });
      expect(deadCredit.statusCode).toBe(422);
      expect(deadCredit.body).toContain('no accrual balance');

      // A disabled type refuses applies (and re-typing — pinned in 23-2).
      const disable = await app.inject({
        method: 'PATCH',
        url: `/api/v1/attendance/leave/types/${compOffId}`,
        headers: ownerHeaders(),
        payload: { enabled: false },
      });
      expect(disable.statusCode).toBe(200);
      const refused = await app.inject({
        method: 'POST',
        url: '/api/v1/attendance/me/leave',
        headers: { ...employeeHeaders(), 'x-idempotency-key': randomUUID() },
        payload: {
          startDate: '2026-12-04',
          endDate: '2026-12-04',
          reason: 'journey disabled',
          leaveTypeId: compOffId,
        },
      });
      expect(refused.statusCode).toBe(422);
      expect(
        (JSON.parse(refused.body) as { error_code: string }).error_code,
      ).toBe('LEAVE_TYPE_DISABLED');
      const reEnable = await app.inject({
        method: 'PATCH',
        url: `/api/v1/attendance/leave/types/${compOffId}`,
        headers: ownerHeaders(),
        payload: { enabled: true },
      });
      expect(reEnable.statusCode).toBe(200);
    },
  );

  maybeItFy(
    '23-13 — an FY-spanning request debits each segment to its own FY',
    async () => {
      // Generous current-FY headroom first, so the refusal below can only
      // come from the FUTURE segment.
      const { rows: todayRows } = await pool.query<{ today: string }>(
        `select (now() at time zone $1)::date::text as today`,
        [TZ],
      );
      const fy = fyOf(todayRows[0].today);
      expect(
        await postCredit({
          userId: employeeA,
          leaveTypeId: unpaidLeave.id,
          year: fy,
          days: 50,
        }),
      ).toBe(201);
      const before = balanceOf(await readBalances(employeeA), 'earned');

      // Mar 30-31 2027 bucket to FY2026; Apr 1 2027 buckets to FY2027 —
      // whose credits are 0, so the FUTURE segment refuses (credits only:
      // no accrual basis, no carry-forward yet).
      const spanning = await app.inject({
        method: 'POST',
        url: '/api/v1/attendance/me/leave',
        headers: { ...employeeHeaders(), 'x-idempotency-key': randomUUID() },
        payload: {
          startDate: '2027-03-30',
          endDate: '2027-04-01',
          reason: 'journey spanning',
          leaveTypeId: unpaidLeave.id,
        },
      });
      expect(spanning.statusCode).toBe(422);
      expect(
        (JSON.parse(spanning.body) as { error_code: string }).error_code,
      ).toBe('LEAVE_INSUFFICIENT_BALANCE');
      expect(
        (JSON.parse(spanning.body) as { message: string }).message,
      ).toContain('needs 1 day');

      // Credit FY2027 with exactly the future segment's need → the same
      // request now fits.
      expect(
        await postCredit({
          userId: employeeA,
          leaveTypeId: unpaidLeave.id,
          year: 2027,
          days: 1,
        }),
      ).toBe(201);
      const retry = await app.inject({
        method: 'POST',
        url: '/api/v1/attendance/me/leave',
        headers: { ...employeeHeaders(), 'x-idempotency-key': randomUUID() },
        payload: {
          startDate: '2027-03-30',
          endDate: '2027-04-01',
          reason: 'journey spanning',
          leaveTypeId: unpaidLeave.id,
        },
      });
      expect(retry.statusCode).toBe(201);

      // The current FY debited TWO days (Mar 30-31) — the Apr 1 day is
      // invisible here, bucketed to FY2027.
      const after = balanceOf(await readBalances(employeeA), 'earned');
      expect(after.consumed).toBe(before.consumed + 2);
      const { rows: dayCount } = await pool.query<{ n: number }>(
        `select count(*)::int as n from public.leave_request_days d
           join public.leave_requests r on r.id = d.leave_request_id
          where r.tenant_id = $1 and d.employee_id = $2
            and d.leave_date between '2027-03-30' and '2027-04-01'`,
        [tenant, employeeA],
      );
      expect(dayCount[0].n).toBe(3);
    },
  );

  maybeItFy(
    '23-13 — off-day rows carry no debit (the Sunday default)',
    async () => {
      const before = balanceOf(await readBalances(employeeA), 'earned');
      // Sun Dec 6 + Mon Dec 7, seeded directly (the apply window rules are
      // not this pin): TWO approved day rows, ONE debit.
      const seededId = await seedLeaveRequest({
        dates: ['2026-12-06', '2026-12-07'],
        state: 'approved',
        leaveTypeId: unpaidLeave.id,
      });
      const { rows: dayCount } = await pool.query<{ n: number }>(
        `select count(*)::int as n from public.leave_request_days
          where leave_request_id = $1 and state = 'approved'`,
        [seededId],
      );
      expect(dayCount[0].n).toBe(2);
      const after = balanceOf(await readBalances(employeeA), 'earned');
      expect(after.consumed).toBe(before.consumed + 1);
    },
  );
});
