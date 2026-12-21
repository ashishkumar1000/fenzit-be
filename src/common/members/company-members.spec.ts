import { SupabaseClient } from '@supabase/supabase-js';
import {
  listCompanyMembers,
  readCreateJobsByMembership,
} from './company-members';

/**
 * A chainable stand-in for the Supabase query builder. Every filter is
 * recorded so a test can prove the company scope and the removed-member rule
 * are applied, and the awaited result is whatever the test hands in.
 */
function stub(result: { data: unknown; error: unknown }) {
  const calls: Array<[string, unknown[]]> = [];
  const builder: Record<string, unknown> = {};
  for (const name of ['select', 'eq', 'neq', 'in', 'order']) {
    builder[name] = jest.fn((...args: unknown[]) => {
      calls.push([name, args]);
      return builder;
    });
  }
  builder['then'] = (resolve: (v: unknown) => void) => resolve(result);
  const from = jest.fn(() => builder);
  const admin = { from } as unknown as SupabaseClient;
  return { admin, calls, from };
}

const identity = (over: Record<string, unknown> = {}) => ({
  name: 'Asha',
  email: 'asha@fenzit.app',
  country_code: '+91',
  phone_number: '9000000001',
  disabled: false,
  ...over,
});

const row = (over: Record<string, unknown> = {}) => ({
  id: 'm-1',
  user_id: 'u-1',
  role: 'employee',
  status: 'active',
  employee_code: 'EMP-001',
  created_at: '2026-10-01T00:00:00Z',
  job_approval_required: true,
  users: identity(),
  ...over,
});

describe('listCompanyMembers', () => {
  it('reads only the named company', async () => {
    const { admin, calls } = stub({ data: [], error: null });
    await listCompanyMembers(admin, 'tenant-A');
    expect(calls).toContainEqual(['eq', ['tenant_id', 'tenant-A']]);
  });

  it('leaves removed members out by default', async () => {
    const { admin, calls } = stub({ data: [], error: null });
    await listCompanyMembers(admin, 'tenant-A');
    expect(calls).toContainEqual(['neq', ['status', 'removed']]);
  });

  it('keeps removed members only when history is asked for', async () => {
    const { admin, calls } = stub({ data: [], error: null });
    await listCompanyMembers(admin, 'tenant-A', { includeRemoved: true });
    expect(calls.map(([name]) => name)).not.toContain('neq');
  });

  it('never returns a disabled person, so they are not shown as team', async () => {
    const { admin } = stub({
      data: [
        row({ user_id: 'u-live' }),
        row({ user_id: 'u-off', users: identity({ disabled: true }) }),
      ],
      error: null,
    });
    const members = await listCompanyMembers(admin, 'tenant-A');
    expect(members.map((m) => m.userId)).toEqual(['u-live']);
  });

  it('returns disabled people only when a history read opts in', async () => {
    const { admin } = stub({
      data: [
        row({ user_id: 'u-live' }),
        row({ user_id: 'u-off', users: identity({ disabled: true }) }),
      ],
      error: null,
    });
    const members = await listCompanyMembers(admin, 'tenant-A', {
      includeDisabled: true,
    });
    expect(members.map((m) => m.userId)).toEqual(['u-live', 'u-off']);
  });

  it('skips a membership whose identity row is missing rather than inventing one', async () => {
    const { admin } = stub({
      data: [row({ user_id: 'u-orphan', users: null }), row()],
      error: null,
    });
    const members = await listCompanyMembers(admin, 'tenant-A');
    expect(members.map((m) => m.userId)).toEqual(['u-1']);
  });

  it('returns no rows and does not query when asked for an empty list of people', async () => {
    const { admin, from } = stub({ data: [row()], error: null });
    await expect(
      listCompanyMembers(admin, 'tenant-A', { userIds: [] }),
    ).resolves.toEqual([]);
    expect(from).not.toHaveBeenCalled();
  });

  it('filters to the given people when userIds is set', async () => {
    const { admin, calls } = stub({ data: [], error: null });
    await listCompanyMembers(admin, 'tenant-A', { userIds: ['u-1', 'u-2'] });
    expect(calls).toContainEqual(['in', ['user_id', ['u-1', 'u-2']]]);
  });

  it('leaves the company owner out when asked', async () => {
    const { admin, calls } = stub({ data: [], error: null });
    await listCompanyMembers(admin, 'tenant-A', { excludeOwner: true });
    expect(calls).toContainEqual(['eq', ['is_owner', false]]);
  });

  it('filters by role when a role is asked for', async () => {
    const { admin, calls } = stub({ data: [], error: null });
    await listCompanyMembers(admin, 'tenant-A', { role: 'company_admin' });
    expect(calls).toContainEqual(['eq', ['role', 'company_admin']]);
  });

  it('maps a row to the member shape, including the company role and status', async () => {
    const { admin } = stub({
      data: [row({ role: 'viewer', status: 'invited' })],
      error: null,
    });
    const [member] = await listCompanyMembers(admin, 'tenant-A');
    expect(member).toEqual({
      membershipId: 'm-1',
      userId: 'u-1',
      name: 'Asha',
      email: 'asha@fenzit.app',
      countryCode: '+91',
      phoneNumber: '9000000001',
      employeeCode: 'EMP-001',
      role: 'viewer',
      status: 'invited',
      createdAt: '2026-10-01T00:00:00Z',
      avatarKey: null,
      canCreateJobs: false,
      jobApprovalRequired: true,
      isOwner: false,
    });
    expect(member).not.toHaveProperty('skills');
  });

  it('28-2: reads is_owner and carries isOwner true for the company owner', async () => {
    const { admin, calls } = stub({
      data: [row({ is_owner: true })],
      error: null,
    });
    const [member] = await listCompanyMembers(admin, 'tenant-A');
    expect(member.isOwner).toBe(true);
    // The select must ask for the column, or the flag above could never be true.
    expect(calls[0][1][0]).toContain('is_owner');
  });

  it('carries the photo key through, and null when the person has no photo', async () => {
    const { admin } = stub({
      data: [
        row({
          user_id: 'u-photo',
          users: identity({ avatar_key: 'avatars/u-photo/p.jpg' }),
        }),
        row({ user_id: 'u-plain' }),
      ],
      error: null,
    });
    const [withPhoto, plain] = await listCompanyMembers(admin, 'tenant-A');
    expect(withPhoto.avatarKey).toBe('avatars/u-photo/p.jpg');
    expect(plain.avatarKey).toBeNull();
  });

  it('flattens skills whether the embed comes back as an object, an array or null', async () => {
    const { admin } = stub({
      data: [
        row({
          users: identity({
            user_skills: [
              { skills: { id: 's-1', name: 'AC' } },
              { skills: [{ id: 's-2', name: 'Plumbing' }] },
              { skills: null },
            ],
          }),
        }),
      ],
      error: null,
    });
    const [member] = await listCompanyMembers(admin, 'tenant-A', {
      withSkills: true,
    });
    expect(member?.skills).toEqual([
      { id: 's-1', name: 'AC' },
      { id: 's-2', name: 'Plumbing' },
    ]);
  });

  it('gives an empty skills list when the person has none', async () => {
    const { admin } = stub({
      data: [row({ users: identity({ user_skills: null }) })],
      error: null,
    });
    const [member] = await listCompanyMembers(admin, 'tenant-A', {
      withSkills: true,
    });
    expect(member?.skills).toEqual([]);
  });

  it('throws when the database read fails, so a caller never sees a false empty team', async () => {
    const dbError = { code: '57P01', message: 'connection lost' };
    const { admin } = stub({ data: null, error: dbError });
    await expect(listCompanyMembers(admin, 'tenant-A')).rejects.toBe(dbError);
  });
});

describe('readCreateJobsByMembership', () => {
  it('maps each membership to its resolved create_jobs flag, scoped to the tenant and module', async () => {
    const { admin, calls, from } = stub({
      data: [
        { membership_id: 'm-1', enabled: true },
        { membership_id: 'm-2', enabled: false },
      ],
      error: null,
    });

    const map = await readCreateJobsByMembership(admin, 'tenant-A', [
      'm-1',
      'm-2',
    ]);

    expect(map).toEqual(
      new Map([
        ['m-1', true],
        ['m-2', false],
      ]),
    );
    expect(from).toHaveBeenCalledWith('effective_app_modules_v');
    expect(calls).toContainEqual(['select', ['membership_id, enabled']]);
    expect(calls).toContainEqual(['eq', ['tenant_id', 'tenant-A']]);
    expect(calls).toContainEqual(['eq', ['module_key', 'create_jobs']]);
    expect(calls).toContainEqual(['in', ['membership_id', ['m-1', 'm-2']]]);
  });

  it('returns an empty map without querying when there are no memberships', async () => {
    const { admin, from } = stub({ data: [], error: null });
    await expect(
      readCreateJobsByMembership(admin, 'tenant-A', []),
    ).resolves.toEqual(new Map());
    expect(from).not.toHaveBeenCalled();
  });

  it('throws a database error instead of silently hiding job-create permission', async () => {
    const dbError = { code: '08006', message: 'connection dropped' };
    const { admin } = stub({ data: null, error: dbError });
    await expect(
      readCreateJobsByMembership(admin, 'tenant-A', ['m-1']),
    ).rejects.toBe(dbError);
  });
});
