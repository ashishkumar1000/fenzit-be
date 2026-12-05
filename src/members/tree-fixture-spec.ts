import type { PoolClient } from 'pg';
import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Plan 28-20 test fixture (not a spec, not built): one company tree served as
 * a pg client and as a PostgREST client, so the same assertions run on both
 * guard sources.
 */
export interface Row {
  user_id: string;
  manager_id: string | null;
  role: 'company_admin' | 'employee' | 'viewer';
  is_owner: boolean;
  status: 'active' | 'invited' | 'removed';
  disabled: boolean;
}

export const TENANT = '22222222-2222-4222-8222-222222222222';

export function row(
  user_id: string,
  role: Row['role'],
  manager_id: string | null,
  over: Partial<Row> = {},
): Row {
  return {
    user_id,
    manager_id,
    role,
    is_owner: false,
    status: 'active',
    disabled: false,
    ...over,
  };
}

/**
 * owner
 * |- a1 (admin)            |- a2 (admin, unrelated peer)
 *    `- e1 (employee, plain manager)
 *       |- a3 (admin)  |- v1 (viewer)
 *       `- (a3) `- e2 (employee, under a3)
 */
export function company(over: Record<string, Partial<Row>> = {}): Row[] {
  const rows = [
    row('owner', 'company_admin', null, { is_owner: true }),
    row('a1', 'company_admin', 'owner'),
    row('a2', 'company_admin', 'owner'),
    row('e1', 'employee', 'a1'),
    row('a3', 'company_admin', 'e1'),
    row('v1', 'viewer', 'e1'),
    row('e2', 'employee', 'a3'),
  ];
  return rows.map((r) => ({ ...r, ...(over[r.user_id] ?? {}) }));
}

export function fakeTx(rows: Row[]) {
  const query = jest.fn().mockResolvedValue({ rows });
  return { tx: { query } as unknown as PoolClient, query };
}

export function fakeSupabase(
  rows: Row[],
  error: { message: string } | null = null,
) {
  const selects: string[] = [];
  const eqs: Array<[string, unknown]> = [];
  const data = rows.map(({ disabled, ...r }) => ({
    ...r,
    users: { disabled },
  }));
  const builder = {
    select: jest.fn((s: string) => {
      selects.push(s);
      return builder;
    }),
    eq: jest.fn((c: string, v: unknown) => {
      eqs.push([c, v]);
      return builder;
    }),
    order: jest.fn(() => builder),
    // The loader pages with .range(); serve the same slices PostgREST would.
    range: jest.fn((from: number, to: number) =>
      Promise.resolve({
        data: error ? null : data.slice(from, to + 1),
        error,
      }),
    ),
  };
  const client = { from: jest.fn(() => builder) } as unknown as SupabaseClient;
  return { client, selects, eqs };
}

export async function statusAndCode(
  p: Promise<unknown>,
): Promise<[number, string] | 'ok'> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    const err = e as {
      getStatus?: () => number;
      getResponse?: () => { error_code?: string };
    };
    return [err.getStatus?.() ?? 0, err.getResponse?.().error_code ?? '?'];
  }
}
