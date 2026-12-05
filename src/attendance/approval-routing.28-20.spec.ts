import type { PoolClient } from 'pg';
import {
  loadApprovalTree,
  resolveApproversWithTree,
  resolveLeaveRoute,
  resolveLeaveRouteWithTree,
  type ApprovalTree,
  type RoutingMember,
} from './approval-routing';
import { MAX_HIERARCHY_DEPTH } from '../common/members/hierarchy';

/**
 * Plan 28-20 — leave routing for a tracked admin/viewer subject. The owner is
 * never tracked; an admin/viewer goes to the nearest ACTIVE manager above them
 * (never themself), else the owner, else waits.
 */

const OWNER = 'owner-0';
const A = 'admin-a';
const B = 'admin-b';
const C = 'admin-c';
const V = 'viewer-1';
const EMP = 'emp-1';
const EMP_MGR = 'emp-mgr';

function m(
  userId: string,
  managerId: string | null,
  o: Partial<Omit<RoutingMember, 'userId' | 'managerId'>> = {},
): RoutingMember {
  return {
    userId,
    managerId,
    role: o.role ?? 'company_admin',
    isOwner: o.isOwner ?? false,
    status: o.status ?? 'active',
    disabled: o.disabled ?? false,
  };
}

const owner = (o: Partial<RoutingMember> = {}) =>
  m(OWNER, null, { isOwner: true, ...o });
const emp = (id: string, mgr: string | null, o: Partial<RoutingMember> = {}) =>
  m(id, mgr, { role: 'employee', ...o });
const tree = (...rows: RoutingMember[]): ApprovalTree =>
  new Map(rows.map((r) => [r.userId, r]));

describe('resolveLeaveRouteWithTree — admin/viewer subject (28-20)', () => {
  it('asks the nearest active manager; the owner is an override, not in the set', () => {
    const route = resolveLeaveRouteWithTree(
      tree(owner(), m(B, OWNER), m(A, B)),
      A,
      A,
    );
    expect(route.tracked).toBe(true);
    expect(route.set).toEqual({ kind: 'single', userId: B });
    expect(route.ownerId).toBe(OWNER);
  });

  it('an admin with no manager resolves to the owner', () => {
    const route = resolveLeaveRouteWithTree(tree(owner(), m(A, null)), A, A);
    expect(route.set).toEqual({ kind: 'single', userId: OWNER });
  });

  it('a viewer subject routes exactly like an admin subject', () => {
    const t = tree(owner(), m(B, OWNER), m(V, B, { role: 'viewer' }));
    expect(resolveLeaveRouteWithTree(t, V, V)).toMatchObject({
      tracked: true,
      set: { kind: 'single', userId: B },
    });
    const noMgr = tree(owner(), m(V, null, { role: 'viewer' }));
    expect(resolveLeaveRouteWithTree(noMgr, V, V).set).toEqual({
      kind: 'single',
      userId: OWNER,
    });
  });

  it('a viewer or plain employee in the chain is the approver (leave only)', () => {
    const t = tree(owner(), m(V, OWNER, { role: 'viewer' }), m(A, V));
    expect(resolveLeaveRouteWithTree(t, A, A).set).toEqual({
      kind: 'single',
      userId: V,
    });
    const t2 = tree(owner(), emp(EMP_MGR, OWNER), m(A, EMP_MGR));
    expect(resolveLeaveRouteWithTree(t2, A, A).set).toEqual({
      kind: 'single',
      userId: EMP_MGR,
    });
  });

  it.each([
    ['removed', { status: 'removed' }],
    ['invited', { status: 'invited' }],
    ['deactivated', { status: 'deactivated' }],
    ['disabled user', { disabled: true }],
  ])('skips a %s link and climbs to the next active manager', (_n, o) => {
    const route = resolveLeaveRouteWithTree(
      tree(owner(), m(C, OWNER), m(B, C, o), m(A, B)),
      A,
      A,
    );
    expect(route.set).toEqual({ kind: 'single', userId: C });
  });

  it('every link inactive: falls to the owner, never to another admin', () => {
    const route = resolveLeaveRouteWithTree(
      tree(
        owner(),
        m(C, OWNER, { status: 'removed' }),
        m(B, C, { disabled: true }),
        m(A, B),
        m('other-admin', OWNER),
      ),
      A,
      A,
    );
    expect(route.set).toEqual({ kind: 'single', userId: OWNER });
  });

  it('owner disabled and nobody reachable: unresolved (the request waits)', () => {
    const route = resolveLeaveRouteWithTree(
      tree(owner({ disabled: true }), m(A, null)),
      A,
      A,
    );
    expect(route.set).toEqual({ kind: 'unresolved', reason: 'ownerless' });
    expect(route.ownerId).toBeNull();
  });

  it('owner removed/invited counts as no owner too', () => {
    for (const status of ['removed', 'invited', 'deactivated']) {
      const route = resolveLeaveRouteWithTree(
        tree(owner({ status }), m(A, OWNER)),
        A,
        A,
      );
      expect(route.set).toEqual({ kind: 'unresolved', reason: 'ownerless' });
    }
  });

  it('owner disabled but an active manager exists: the manager still decides', () => {
    const route = resolveLeaveRouteWithTree(
      tree(owner({ disabled: true }), m(B, OWNER), m(A, B)),
      A,
      A,
    );
    expect(route.set).toEqual({ kind: 'single', userId: B });
    expect(route.ownerId).toBeNull();
  });

  it('an A<->B admin loop the walk must climb through is unresolved/corrupt, never self-decided', () => {
    // B is parked, so A's walk climbs past B, back to A: a loop, not an owner.
    const route = resolveLeaveRouteWithTree(
      tree(owner(), m(A, B), m(B, A, { status: 'deactivated' })),
      A,
      A,
    );
    expect(route.set).toEqual({ kind: 'unresolved', reason: 'corrupt' });
    expect(route.tracked).toBe(true);
  });

  it('a self-pointer is corrupt, not a self-approval', () => {
    const route = resolveLeaveRouteWithTree(tree(owner(), m(A, A)), A, A);
    expect(route.set).toEqual({ kind: 'unresolved', reason: 'corrupt' });
  });

  it('a loop that does not include the subject is still corrupt', () => {
    const route = resolveLeaveRouteWithTree(
      tree(
        owner(),
        m(A, B),
        m(B, C, { disabled: true }),
        m(C, B, { disabled: true }),
      ),
      A,
      A,
    );
    expect(route.set).toEqual({ kind: 'unresolved', reason: 'corrupt' });
  });

  it('an absurdly deep chain of inactive links is corrupt, not a hang', () => {
    const rows: RoutingMember[] = [owner()];
    const depth = MAX_HIERARCHY_DEPTH + 5;
    rows.push(m('n0', OWNER, { status: 'removed' }));
    for (let i = 1; i < depth; i += 1) {
      rows.push(m(`n${i}`, `n${i - 1}`, { status: 'removed' }));
    }
    rows.push(m(A, `n${depth - 1}`));
    expect(resolveLeaveRouteWithTree(tree(...rows), A, A).set).toEqual({
      kind: 'unresolved',
      reason: 'corrupt',
    });
  });

  it('a manager pointer outside the company falls to the owner', () => {
    const route = resolveLeaveRouteWithTree(tree(owner(), m(A, 'ghost')), A, A);
    expect(route.set).toEqual({ kind: 'single', userId: OWNER });
  });

  it('an on-behalf actor who is the nearest manager is skipped (never decides their own filing)', () => {
    const t = tree(owner(), m(C, OWNER), m(B, C), m(A, B));
    expect(resolveLeaveRouteWithTree(t, A, B).set).toEqual({
      kind: 'single',
      userId: C,
    });
  });

  it('an unknown subject is corrupt and not tracked', () => {
    expect(
      resolveLeaveRouteWithTree(tree(owner()), 'nobody', 'nobody'),
    ).toEqual({
      set: { kind: 'unresolved', reason: 'corrupt' },
      tracked: false,
      ownerId: OWNER,
    });
  });

  it('the owner is never a tracked subject', () => {
    const route = resolveLeaveRouteWithTree(
      tree(owner(), m(A, OWNER)),
      OWNER,
      OWNER,
    );
    expect(route.tracked).toBe(false);
  });

  it('subject ids are case-insensitive (upper-case client id)', () => {
    const route = resolveLeaveRouteWithTree(
      tree(owner(), m('admin-a', null)),
      'ADMIN-A',
      'ADMIN-A',
    );
    expect(route.tracked).toBe(true);
    expect(route.set).toEqual({ kind: 'single', userId: OWNER });
  });
});

describe('employee subject and jobs are unchanged when admins hold pointers (28-20)', () => {
  // Admins now carry manager pointers; the shared walk must still treat a
  // company_admin node as the top and ignore its pointer.
  const withPointers = tree(
    owner(),
    m(A, OWNER),
    m(B, A),
    emp(EMP_MGR, B),
    emp(EMP, EMP_MGR),
  );

  it('employee leave: nearest manager, same answer as the shared (jobs) walk', () => {
    const route = resolveLeaveRouteWithTree(withPointers, EMP, EMP);
    expect(route.tracked).toBe(false);
    expect(route.set).toEqual({ kind: 'single', userId: EMP_MGR });
    expect(route.set).toEqual(resolveApproversWithTree(withPointers, EMP, EMP));
  });

  it('climbing past an inactive admin ignores that admin pointer and fans out to all active admins', () => {
    const t = tree(
      owner(),
      m(A, OWNER),
      m(B, A, { status: 'deactivated' }),
      emp(EMP, B),
    );
    const expected = {
      kind: 'fallback',
      userIds: [OWNER, A].sort(),
    };
    expect(resolveApproversWithTree(t, EMP, EMP)).toEqual(expected);
    expect(resolveLeaveRouteWithTree(t, EMP, EMP).set).toEqual(expected);
  });

  it('an unassigned employee still falls back to every active admin (owner included)', () => {
    const t = tree(owner(), m(A, OWNER), emp(EMP, null));
    expect(resolveLeaveRouteWithTree(t, EMP, EMP).set).toEqual({
      kind: 'fallback',
      userIds: [A, OWNER].sort(),
    });
  });

  it('the shared (jobs) resolver still answers `self` for an admin even with a pointer', () => {
    expect(resolveApproversWithTree(withPointers, B, B)).toEqual({
      kind: 'self',
      userId: B,
    });
  });
});

describe('loader-level routing (28-20)', () => {
  function txOver(rows: Array<Record<string, unknown>>): PoolClient {
    return {
      query: jest.fn().mockResolvedValue({ rows }),
    } as unknown as PoolClient;
  }
  const row = (
    user_id: string,
    manager_id: string | null,
    role: string,
    is_owner: unknown,
    extra: Record<string, unknown> = {},
  ) => ({
    user_id,
    manager_id,
    role,
    is_owner,
    status: 'active',
    disabled: false,
    ...extra,
  });

  it('an admin with no manager resolves to {single: OWNER} through the loader', async () => {
    const tx = txOver([
      row(OWNER, null, 'company_admin', true),
      row(A, null, 'company_admin', false),
    ]);
    const route = await resolveLeaveRoute(tx, 'tenant', A, A);
    expect(route).toEqual({
      set: { kind: 'single', userId: OWNER },
      tracked: true,
      ownerId: OWNER,
    });
  });

  it('the loader reads is_owner; a null/missing flag is not an owner', async () => {
    const t = await loadApprovalTree(
      txOver([
        row(OWNER, null, 'company_admin', true),
        row(A, null, 'company_admin', null),
        row(B, null, 'company_admin', 'true'),
      ]),
      'tenant',
    );
    expect(t.get(OWNER)?.isOwner).toBe(true);
    expect(t.get(A)?.isOwner).toBe(false);
    expect(t.get(B)?.isOwner).toBe(false);
  });

  it('a membership without the owner flag set never becomes the terminal owner', async () => {
    const tx = txOver([
      row(OWNER, null, 'company_admin', false),
      row(A, null, 'company_admin', false),
    ]);
    const route = await resolveLeaveRoute(tx, 'tenant', A, A);
    expect(route.set).toEqual({ kind: 'unresolved', reason: 'ownerless' });
  });

  it('employee routing through the loader is unchanged with pointered admins', async () => {
    const tx = txOver([
      row(OWNER, null, 'company_admin', true),
      row(A, OWNER, 'company_admin', false),
      row(EMP, A, 'employee', false),
    ]);
    const route = await resolveLeaveRoute(tx, 'tenant', EMP, EMP);
    expect(route.tracked).toBe(false);
    expect(route.set).toEqual({ kind: 'single', userId: A });
  });
});
