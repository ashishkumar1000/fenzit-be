import { resolveDefaultManager } from './default-manager';

/**
 * Story 24-8's default manager now follows the owner (story 28-2). These are
 * white-box over the one query: the ORDER BY, the disabled filter and the
 * leaver exclusion are the whole contract.
 */
describe('resolveDefaultManager (story 24-8, owner-first since 28-2)', () => {
  function txWith(rows: Array<{ user_id: string }>) {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const tx = {
      query: jest.fn((sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        return { rows };
      }),
    };
    return { tx, calls };
  }

  it('orders the owner first, then the earliest active admin', async () => {
    const { tx, calls } = txWith([{ user_id: 'owner-1' }]);

    await expect(resolveDefaultManager(tx as never, 'tenant-1')).resolves.toBe(
      'owner-1',
    );

    expect(calls[0].sql).toContain(
      'order by m.is_owner desc, m.created_at, m.user_id',
    );
    // A disabled owner (Fenzit staff can disable an account) no longer serves.
    expect(calls[0].sql).toContain('not u.disabled');
    expect(calls[0].sql).toContain("m.role = 'company_admin'");
    expect(calls[0].sql).toContain("m.status = 'active'");
  });

  it('keeps the leaver out of the answer', async () => {
    const { tx, calls } = txWith([{ user_id: 'admin-2' }]);

    await resolveDefaultManager(tx as never, 'tenant-1', 'leaver-1');

    expect(calls[0].sql).toContain('m.user_id <> $2');
    expect(calls[0].params).toEqual(['tenant-1', 'leaver-1']);
  });

  it('answers null instead of inventing a manager when nobody qualifies', async () => {
    const { tx } = txWith([]);

    await expect(
      resolveDefaultManager(tx as never, 'tenant-1'),
    ).resolves.toBeNull();
  });
});
