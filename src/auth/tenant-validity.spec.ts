import type { SupabaseClient } from '@supabase/supabase-js';
import {
  NEW_COMPANY_VALIDITY_DAYS,
  startCompanyValidity,
} from './tenant-validity';

const TENANT_ID = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2026-12-01T00:00:00.000Z');
/** NOW + 180 days, i.e. 2027-05-30T00:00:00.000Z. */
const END = '2027-05-30T00:00:00.000Z';

type Filter = [op: string, column: string, value: unknown];

/**
 * A fake `tenants` table that behaves like the real guarded UPDATE: the write
 * only lands while `validity_until` is NULL. Records every statement so the
 * test can pin the predicate the idempotency depends on.
 */
function makeAdmin(
  opts: { validityUntil?: string | null; error?: unknown } = {},
) {
  const state: {
    validity_until: string | null;
    trial_ends_at: string | null;
    updated_at: string | null;
  } = {
    validity_until: opts.validityUntil ?? null,
    trial_ends_at: null,
    updated_at: null,
  };
  const statements: Array<{
    patch: Record<string, unknown>;
    filters: Filter[];
  }> = [];
  const from = jest.fn((table: string) => {
    if (table !== 'tenants') throw new Error(`unexpected table ${table}`);
    return {
      update: (patch: Record<string, unknown>) => {
        const filters: Filter[] = [];
        const node = {
          eq: (column: string, value: unknown) => {
            filters.push(['eq', column, value]);
            return node;
          },
          is: (column: string, value: unknown) => {
            filters.push(['is', column, value]);
            statements.push({ patch, filters });
            if (opts.error) return Promise.resolve({ error: opts.error });
            if (state.validity_until === null) Object.assign(state, patch);
            return Promise.resolve({ error: null, data: null });
          },
        };
        return node;
      },
    };
  });
  return {
    admin: { from } as unknown as SupabaseClient,
    from,
    state,
    statements,
  };
}

describe('startCompanyValidity', () => {
  it('gives a new company 180 days: validity_until and trial_ends_at share one instant', async () => {
    const { admin, state, statements } = makeAdmin();

    await startCompanyValidity(admin, TENANT_ID, NOW);

    expect(NEW_COMPANY_VALIDITY_DAYS).toBe(180);
    expect(statements).toHaveLength(1);
    expect(statements[0].patch).toEqual({
      validity_until: END,
      trial_ends_at: END,
      updated_at: NOW.toISOString(),
    });
    // Scoped to this company, and only while it has no date yet.
    expect(statements[0].filters).toEqual([
      ['eq', 'id', TENANT_ID],
      ['is', 'validity_until', null],
    ]);
    expect(state.validity_until).toBe(END);
    expect(state.trial_ends_at).toBe(END);
  });

  it('never moves a date that is already set (a repeat setup call is a no-op)', async () => {
    const existing = '2027-01-31T00:00:00.000Z';
    const { admin, state, statements } = makeAdmin({ validityUntil: existing });

    await startCompanyValidity(admin, TENANT_ID, NOW);

    // The single statement still carries the NULL guard …
    expect(statements[0].filters).toContainEqual([
      'is',
      'validity_until',
      null,
    ]);
    // … so the stored dates are untouched.
    expect(state.validity_until).toBe(existing);
    expect(state.trial_ends_at).toBeNull();
  });

  it('throws the database error so company setup can fail and be retried', async () => {
    const dbError = { code: '08006', message: 'connection failure' };
    const { admin } = makeAdmin({ error: dbError });

    await expect(startCompanyValidity(admin, TENANT_ID, NOW)).rejects.toBe(
      dbError,
    );
  });
});
