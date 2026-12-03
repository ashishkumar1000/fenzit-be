import { SupabaseClientFactory } from '../factories/supabase-client.factory';
import { MembershipResolver } from './membership-resolver';

/**
 * Story 28-2: the resolver is the one place the request user's `isOwner` comes
 * from, and its select is the line that can break every authenticated request.
 * These tests pin the select and the mapping, not the guard around it.
 */
function build(result: { data?: unknown; error?: unknown }) {
  const selects: string[] = [];
  const builder: Record<string, unknown> = {};
  builder['select'] = jest.fn((cols: string) => {
    selects.push(cols);
    return builder;
  });
  builder['eq'] = jest.fn(() => builder);
  builder['maybeSingle'] = jest.fn(() => Promise.resolve(result));
  const admin = { from: jest.fn(() => builder) };
  const factory = {
    createAdmin: jest.fn(() => admin),
  } as unknown as jest.Mocked<SupabaseClientFactory>;
  return { resolver: new MembershipResolver(factory), selects };
}

const userRow = (over: Record<string, unknown> = {}) => ({
  id: 'user-1',
  platform_admin: false,
  disabled: false,
  memberships: [
    {
      tenant_id: 'tenant-1',
      role: 'company_admin',
      status: 'active',
      is_owner: false,
    },
  ],
  ...over,
});

describe('MembershipResolver (story 28-2)', () => {
  it('requests is_owner in the membership embed', async () => {
    const { resolver, selects } = build({ data: userRow(), error: null });
    await resolver.resolve('user-1');
    expect(selects[0]).toContain('is_owner');
  });

  it('maps the owner flag from the active membership', async () => {
    const { resolver } = build({
      data: userRow({
        memberships: [
          {
            tenant_id: 'tenant-1',
            role: 'company_admin',
            status: 'active',
            is_owner: true,
          },
        ],
      }),
      error: null,
    });
    await expect(resolver.resolve('user-1')).resolves.toMatchObject({
      membership: { tenantId: 'tenant-1', isOwner: true },
    });
  });

  it('a missing or non-active membership answers null, never a guessed owner', async () => {
    const { resolver } = build({
      data: userRow({
        memberships: [
          {
            tenant_id: 'tenant-1',
            role: 'employee',
            status: 'invited',
            is_owner: true,
          },
        ],
      }),
      error: null,
    });
    await expect(resolver.resolve('user-1')).resolves.toMatchObject({
      membership: null,
    });
  });

  it('a missing is_owner reads false', async () => {
    const { resolver } = build({
      data: userRow({
        memberships: [
          { tenant_id: 'tenant-1', role: 'employee', status: 'active' },
        ],
      }),
      error: null,
    });
    await expect(resolver.resolve('user-1')).resolves.toMatchObject({
      membership: { isOwner: false },
    });
  });

  it('an unknown user answers null; a database error throws', async () => {
    const unknown = build({ data: null, error: null });
    await expect(unknown.resolver.resolve('ghost')).resolves.toBeNull();
    const broken = build({ data: null, error: { message: 'down' } });
    await expect(broken.resolver.resolve('user-1')).rejects.toMatchObject({
      message: 'down',
    });
  });
});
