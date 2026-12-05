import { Pool } from 'pg';
import { randomInt, randomUUID } from 'crypto';
import { purgeCompanyChildren } from './attendance-company-fixture';

/**
 * Throwaway-company fixture for the 28-20 real-DB suites: one tenant, members
 * seeded by name, everything removed again in `teardown`. Only ever touches
 * the ids it created.
 */
export type SeedRole = 'company_admin' | 'employee' | 'viewer';

export interface SeedMember {
  role: SeedRole;
  status?: 'active' | 'invited' | 'deactivated' | 'removed';
  manager?: string | null; // a key of an earlier seeded member
  owner?: boolean;
  disabled?: boolean;
}

export const DATABASE_URL = process.env['DATABASE_URL'] ?? '';
export const IS_REAL_DB =
  DATABASE_URL !== '' && !DATABASE_URL.includes('test:test');

export class TrackedFixture {
  readonly pool = new Pool({ connectionString: DATABASE_URL, max: 2 });
  readonly tenant = randomUUID();
  readonly ids: Record<string, string> = {};
  private phoneSeq = randomInt(40_000_000);

  /** Seed in order: a member's manager must already exist. */
  async seed(members: Record<string, SeedMember>): Promise<void> {
    const keys = Object.keys(members);
    const owner = keys.find((k) => members[k].owner);
    for (const k of keys) this.ids[k] = randomUUID();
    await this.pool.query(
      `insert into public.users (id, name, country_code, phone_number, disabled)
       select u, 'tracked probe', '+91', ph, d
         from unnest($1::uuid[], $2::text[], $3::boolean[]) as t(u, ph, d)`,
      [
        keys.map((k) => this.ids[k]),
        keys.map(() => String(930000000 + (this.phoneSeq++ % 40_000_000))),
        keys.map((k) => members[k].disabled === true),
      ],
    );
    await this.pool.query(
      `insert into public.tenants (id, created_by, company_name, state_code, timezone)
       values ($1, $2, $3, 'KA', 'Asia/Kolkata')`,
      [
        this.tenant,
        this.ids[owner ?? keys[0]],
        `28-20 probe ${this.tenant.slice(0, 8)}`,
      ],
    );
    await this.pool.query(
      `insert into public.attendance_settings (tenant_id, enabled, setup_completed_at)
       values ($1, true, now())`,
      [this.tenant],
    );
    for (const k of keys) {
      const m = members[k];
      await this.pool.query(
        `insert into public.memberships (user_id, tenant_id, role, status, manager_id)
         values ($1, $2, $3, $4, null)`,
        [this.ids[k], this.tenant, m.role, m.status ?? 'active'],
      );
    }
    // Pointers (and the owner flag) go in a second pass: the composite FK
    // wants the target row, and a hand-written loop needs both rows first.
    for (const k of keys) await this.point(k, members[k].manager ?? null);
    if (owner) {
      await this.pool.query(
        'update public.memberships set is_owner = true where tenant_id = $1 and user_id = $2',
        [this.tenant, this.ids[owner]],
      );
    }
  }

  async point(key: string, manager: string | null): Promise<void> {
    await this.pool.query(
      'update public.memberships set manager_id = $3 where tenant_id = $1 and user_id = $2',
      [this.tenant, this.ids[key], manager === null ? null : this.ids[manager]],
    );
  }

  /** Names for a list of user ids, sorted, for readable assertions. */
  names(userIds: Iterable<string> | null): string[] | null {
    if (userIds === null) return null;
    const byId = new Map(Object.entries(this.ids).map(([k, v]) => [v, k]));
    return [...userIds].map((id) => byId.get(id) ?? id).sort();
  }

  async teardown(): Promise<void> {
    try {
      await purgeCompanyChildren(this.pool, [this.tenant]);
      await this.pool.query('delete from public.tenants where id = $1', [
        this.tenant,
      ]);
      await this.pool.query(
        'delete from public.users where id = any($1::uuid[])',
        [Object.values(this.ids)],
      );
    } finally {
      await this.pool.end();
    }
  }
}
