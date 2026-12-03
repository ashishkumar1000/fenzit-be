import { SupabaseClient } from '@supabase/supabase-js';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  seedCompany,
  purgeCompany,
  serviceRoleClient,
} from '../helpers/rls-seed';
import { resolveDefaultManager } from '../../src/common/members/default-manager';

/**
 * Story 28-2 — the database's half of "one owner per company" (real DB).
 *
 * The service guards answer first with a plain 409; these legs prove the
 * database refuses the state anyway (the check and the partial unique index),
 * and that `setup_tenant_for_owner` marks a new company's creator as its owner
 * without ever producing a second one.
 *
 * Runs only against a real database when explicitly opted in
 * (`ALLOW_LIVE_PROBES=1`), including the live project — this is the deliberate
 * exception to the member-function suites' POINTS_AT_LIVE guard (the live DB
 * is the house target and all of its data is dummy). The opt-in keeps a
 * routine `test:e2e:real` (which loads .env) from touching live rows by
 * accident. Every row is a throwaway UUID company, purged before and after.
 */
const SUPABASE_URL = process.env['SUPABASE_URL'] ?? '';
const DATABASE_URL = process.env['DATABASE_URL'] ?? '';
const IS_REAL_DB =
  process.env['ALLOW_LIVE_PROBES'] === '1' &&
  SUPABASE_URL !== '' &&
  !SUPABASE_URL.includes('test.supabase.co') &&
  DATABASE_URL !== '';

// Real-DB seeding and teardown take seconds, not milliseconds.
jest.setTimeout(60_000);

describe('one owner per company (28-2, real DB)', () => {
  const maybeIt = IS_REAL_DB ? it : it.skip;
  let service: SupabaseClient;
  let pool: Pool;

  const TENANT = randomUUID();
  const CREATOR = randomUUID();
  const OTHER_ADMIN = randomUUID();
  const SETUP_USER = randomUUID();
  const PEOPLE = [CREATOR, OTHER_ADMIN, SETUP_USER];
  const phones = PEOPLE.map(
    (_, i) => `8${Date.now()}`.slice(-9) + String(i + 1),
  );

  beforeAll(async () => {
    service = serviceRoleClient();
    pool = new Pool({
      connectionString: DATABASE_URL,
      ssl: { rejectUnauthorized: false },
      max: 2,
    });
  });

  async function cleanup() {
    // A setup call creates its own tenant with this person as creator, so that
    // company must go before the person can be deleted (FK RESTRICT).
    const { data } = await service
      .from('memberships')
      .select('tenant_id')
      .eq('user_id', SETUP_USER);
    for (const row of data ?? []) {
      await purgeCompany(service, row.tenant_id as string, [SETUP_USER]);
    }
    await purgeCompany(service, TENANT, PEOPLE);
  }

  beforeEach(async () => {
    await cleanup();
    await seedCompany(service, {
      tenantId: TENANT,
      companyName: 'Owner probe',
      createdBy: CREATOR,
      people: [
        // OTHER_ADMIN's membership is created first; CREATOR (the owner) last.
        { id: OTHER_ADMIN, phone: phones[1], role: 'company_admin' },
        { id: CREATOR, phone: phones[0], role: 'company_admin' },
        { id: SETUP_USER, phone: phones[2], role: null },
      ],
    });
    // The migration's backfill result for this company.
    const { error } = await service
      .from('memberships')
      .update({ is_owner: true })
      .eq('tenant_id', TENANT)
      .eq('user_id', CREATOR);
    expect(error).toBeNull();
  });

  afterAll(async () => {
    await cleanup();
    await pool.end();
  });

  maybeIt(
    'the default manager follows the owner over an earlier-created admin, and falls back when the owner is disabled',
    async () => {
      // OTHER_ADMIN was created first; the owner still wins the ranking.
      await expect(resolveDefaultManager(pool as never, TENANT)).resolves.toBe(
        CREATOR,
      );

      const off = await service
        .from('users')
        .update({ disabled: true })
        .eq('id', CREATOR);
      expect(off.error).toBeNull();
      await expect(resolveDefaultManager(pool as never, TENANT)).resolves.toBe(
        OTHER_ADMIN,
      );

      const on = await service
        .from('users')
        .update({ disabled: false })
        .eq('id', CREATOR);
      expect(on.error).toBeNull();
    },
  );

  maybeIt('refuses a second owner in the same company', async () => {
    const { error } = await service
      .from('memberships')
      .update({ is_owner: true })
      .eq('tenant_id', TENANT)
      .eq('user_id', OTHER_ADMIN);

    expect(error?.code).toBe('23505');
    const { count } = await service
      .from('memberships')
      .select('id', { count: 'exact', head: true })
      .eq('tenant_id', TENANT)
      .eq('is_owner', true);
    expect(count).toBe(1);
  });

  maybeIt(
    'refuses demoting the owner to a role that is not an active company admin',
    async () => {
      const { error } = await service
        .from('memberships')
        .update({ role: 'employee' })
        .eq('tenant_id', TENANT)
        .eq('user_id', CREATOR);

      expect(error?.code).toBe('23514');
    },
  );

  maybeIt('refuses deactivating the owner', async () => {
    const { error } = await service
      .from('memberships')
      .update({ status: 'deactivated' })
      .eq('tenant_id', TENANT)
      .eq('user_id', CREATOR);

    expect(error?.code).toBe('23514');
  });

  maybeIt(
    'setup_tenant_for_owner marks the creator owner, and a repeat call never adds a second',
    async () => {
      const first = await service.rpc('setup_tenant_for_owner', {
        p_user_id: SETUP_USER,
        p_company_name: 'Owner probe two',
        p_gstin: null,
        p_address: null,
        p_state_code: 'KA',
        p_upi_vpa: null,
      });
      expect(first.error).toBeNull();
      const firstRow = (
        first.data as Array<{ id: string; inserted: boolean }>
      )[0];
      expect(firstRow.inserted).toBe(true);

      const second = await service.rpc('setup_tenant_for_owner', {
        p_user_id: SETUP_USER,
        p_company_name: 'Owner probe two',
        p_gstin: null,
        p_address: null,
        p_state_code: 'KA',
        p_upi_vpa: null,
      });
      expect(second.error).toBeNull();

      const { data, error } = await service
        .from('memberships')
        .select('tenant_id, is_owner, role, status')
        .eq('user_id', SETUP_USER);
      expect(error).toBeNull();
      expect(data).toHaveLength(1);
      expect(data![0]).toMatchObject({
        tenant_id: firstRow.id,
        is_owner: true,
        role: 'company_admin',
        status: 'active',
      });
    },
  );
});
