/**
 * 28-20 — the TS leave resolver (`resolveLeaveRouteWithTree`) and the SQL twin
 * `attendance_leave_approvers` must answer the same approver set for every
 * (subject, actor) pair on one seeded tree. The owner is an override, never
 * part of the set (except as the terminal step). NULL = unresolved.
 *
 * Tenant A has a healthy owner; tenant B has a DISABLED owner. Both are
 * walked in full (parity), and a literal table pins the answers that matter.
 */
import {
  TrackedFixture,
  IS_REAL_DB,
  type SeedMember,
} from '../helpers/tracked-fixture';
import {
  loadApprovalTree,
  resolveLeaveRouteWithTree,
  type ApproverSet,
} from '../../src/attendance/approval-routing';

jest.setTimeout(120_000);

const maybeDescribe = IS_REAL_DB ? describe : describe.skip;

const admin = (
  manager: string | null,
  extra: Partial<SeedMember> = {},
): SeedMember => ({
  role: 'company_admin',
  manager,
  ...extra,
});
const viewer = (manager: string | null): SeedMember => ({
  role: 'viewer',
  manager,
});
const employee = (
  manager: string | null,
  extra: Partial<SeedMember> = {},
): SeedMember => ({
  role: 'employee',
  manager,
  ...extra,
});

const TREE_A: Record<string, SeedMember> = {
  OWNER: admin(null, { owner: true }),
  ADMIN1: admin('OWNER'),
  ADMIN2: admin('ADMIN1'), // admins carry pointers now
  VIEWER_MGR: viewer('ADMIN1'),
  EMP_UNDER_VIEWER: employee('VIEWER_MGR'),
  VIEWER_UNDER_VIEWER: viewer('VIEWER_MGR'),
  ADMIN_UNDER_VIEWER: admin('VIEWER_MGR'),
  PARKED: employee('ADMIN1', { status: 'deactivated' }), // inactive link
  EMP_UNDER_PARKED: employee('PARKED'),
  ADMIN_UNDER_PARKED: admin('PARKED'),
  DISABLED_MGR: employee('OWNER', { disabled: true }), // inactive link
  VIEWER_UNDER_DISABLED: viewer('DISABLED_MGR'),
  ADMIN_NO_MGR: admin(null), // chain ends: the owner
  EMP_NO_MGR: employee(null), // fallback to every active admin
  // Admin loop. A live neighbour decides at once (the walk stops at the first
  // active member), so only a loop through an inactive link can wait.
  LOOP_A: admin('LOOP_B'),
  LOOP_B: admin('LOOP_A', { status: 'deactivated' }),
  LOOP_EMP: employee('LOOP_A'),
  ADMIN_CYC: admin('CYC_PARKED'), // chain climbs back through the subject
  CYC_PARKED: employee('ADMIN_CYC', { status: 'deactivated' }),
  REMOVED_MGR: employee(null, { status: 'removed' }),
  EMP_UNDER_REMOVED: employee('REMOVED_MGR'),
  ADMIN_UNDER_REMOVED: admin('REMOVED_MGR'),
  REMOVED_ADMIN: admin(null, { status: 'removed' }), // removed subject
  REMOVED_EMP: employee(null, { status: 'removed' }),
};

const TREE_B: Record<string, SeedMember> = {
  OWNER: admin(null, { owner: true, disabled: true }),
  ADMIN_B1: admin('OWNER'),
  ADMIN_B2: admin('ADMIN_B1'),
  VIEWER_B: viewer('OWNER'),
  VIEWER_B_UNDER_ADMIN: viewer('ADMIN_B1'),
  ADMIN_NO_MGR: admin(null),
  EMP_B: employee('OWNER'),
};

const flatten = (set: ApproverSet): string[] | null => {
  switch (set.kind) {
    case 'single':
      return [set.userId];
    case 'fallback':
      return [...set.userIds].sort();
    case 'self':
      throw new Error('the leave resolver must never answer self');
    default:
      return null;
  }
};

maybeDescribe('28-20 leave approvers — TS vs SQL parity', () => {
  const a = new TrackedFixture();
  const b = new TrackedFixture();

  beforeAll(async () => {
    await a.seed(TREE_A);
    await b.seed(TREE_B);
  });

  afterAll(async () => {
    if (!IS_REAL_DB) return;
    await a.teardown();
    await b.teardown();
  });

  const sql = async (fx: TrackedFixture, subject: string, actor: string) =>
    fx.names(
      (
        await fx.pool.query<{ ids: string[] | null }>(
          'select public.attendance_leave_approvers($1, $2, $3) as ids',
          [fx.tenant, fx.ids[subject], fx.ids[actor]],
        )
      ).rows[0].ids,
    );

  const ts = async (fx: TrackedFixture, subject: string, actor: string) => {
    const tx = await fx.pool.connect();
    try {
      const tree = await loadApprovalTree(tx as never, fx.tenant);
      return fx.names(
        flatten(
          resolveLeaveRouteWithTree(tree, fx.ids[subject], fx.ids[actor]).set,
        ),
      );
    } finally {
      tx.release();
    }
  };

  /** Every subject x {self, ADMIN1/ADMIN_B1, OWNER} as the actor. */
  const parity = async (
    fx: TrackedFixture,
    tree: Record<string, SeedMember>,
    actors: string[],
  ) => {
    const mismatches: string[] = [];
    let compared = 0;
    for (const subject of Object.keys(tree)) {
      for (const actor of ['self', ...actors]) {
        const who = actor === 'self' ? subject : actor;
        const [t, s] = [
          await ts(fx, subject, who),
          await sql(fx, subject, who),
        ];
        compared += 1;
        if (JSON.stringify(t) !== JSON.stringify(s)) {
          mismatches.push(
            `${subject} by ${who}: TS ${JSON.stringify(t)} vs SQL ${JSON.stringify(s)}`,
          );
        }
      }
    }
    return { mismatches, compared };
  };

  it('tenant A (healthy owner): TS and SQL agree for every subject and actor', async () => {
    const { mismatches, compared } = await parity(a, TREE_A, [
      'ADMIN1',
      'OWNER',
      'EMP_NO_MGR',
    ]);
    expect(compared).toBe(Object.keys(TREE_A).length * 4);
    expect(mismatches).toEqual([]);
  });

  it('tenant B (disabled owner): TS and SQL agree for every subject and actor', async () => {
    const { mismatches, compared } = await parity(b, TREE_B, [
      'ADMIN_B1',
      'OWNER',
    ]);
    expect(compared).toBe(Object.keys(TREE_B).length * 3);
    expect(mismatches).toEqual([]);
  });

  const TABLE_A: Array<[string, string, string[] | null]> = [
    // [subject, actor, expected approver set]
    ['ADMIN1', 'ADMIN1', ['OWNER']],
    ['ADMIN2', 'ADMIN2', ['ADMIN1']],
    ['VIEWER_MGR', 'VIEWER_MGR', ['ADMIN1']],
    ['ADMIN_UNDER_VIEWER', 'ADMIN_UNDER_VIEWER', ['VIEWER_MGR']], // viewer manager decides
    ['VIEWER_UNDER_VIEWER', 'VIEWER_UNDER_VIEWER', ['VIEWER_MGR']],
    ['EMP_UNDER_VIEWER', 'EMP_UNDER_VIEWER', ['VIEWER_MGR']],
    ['ADMIN_UNDER_PARKED', 'ADMIN_UNDER_PARKED', ['ADMIN1']], // inactive link skipped
    ['EMP_UNDER_PARKED', 'EMP_UNDER_PARKED', ['ADMIN1']],
    ['VIEWER_UNDER_DISABLED', 'VIEWER_UNDER_DISABLED', ['OWNER']], // disabled link skipped
    ['ADMIN_NO_MGR', 'ADMIN_NO_MGR', ['OWNER']], // no manager: the owner
    ['ADMIN_UNDER_REMOVED', 'ADMIN_UNDER_REMOVED', ['OWNER']],
    ['REMOVED_ADMIN', 'REMOVED_ADMIN', ['OWNER']], // removed subject
    ['LOOP_A', 'LOOP_A', null], // loop through an inactive admin waits
    ['LOOP_B', 'LOOP_B', ['LOOP_A']], // a live neighbour decides at once
    ['ADMIN_CYC', 'ADMIN_CYC', null], // climbs back through the subject
    ['LOOP_EMP', 'LOOP_EMP', ['LOOP_A']], // employee walk stops at an admin node
    ['ADMIN2', 'ADMIN1', ['OWNER']], // on-behalf: the actor never decides, climb on
    ['VIEWER_MGR', 'ADMIN1', ['OWNER']],
  ];

  it.each(TABLE_A)(
    'tenant A: %s filed by %s resolves to %j (TS and SQL)',
    async (subject, actor, expected) => {
      expect(await ts(a, subject, actor)).toEqual(expected);
      expect(await sql(a, subject, actor)).toEqual(expected);
    },
  );

  it('tenant A: an unassigned employee falls back to every active, enabled admin (viewers never)', async () => {
    const got = await sql(a, 'EMP_NO_MGR', 'EMP_NO_MGR');
    expect(got).toEqual(await ts(a, 'EMP_NO_MGR', 'EMP_NO_MGR'));
    expect(got).toContain('OWNER');
    expect(got).toContain('ADMIN1');
    expect(got).not.toContain('VIEWER_MGR');
    expect(got).not.toContain('EMP_NO_MGR');
  });

  it('tenant A: the owner is an override, not a set member, when a manager exists', async () => {
    for (const subject of ['ADMIN2', 'VIEWER_MGR', 'ADMIN_UNDER_VIEWER']) {
      expect(await sql(a, subject, subject)).not.toContain('OWNER');
    }
  });

  const TABLE_B: Array<[string, string, string[] | null]> = [
    ['ADMIN_B1', 'ADMIN_B1', null], // owner disabled: the request waits
    ['VIEWER_B', 'VIEWER_B', null],
    ['ADMIN_NO_MGR', 'ADMIN_NO_MGR', null],
    ['ADMIN_B2', 'ADMIN_B2', ['ADMIN_B1']], // a live manager still decides
    ['VIEWER_B_UNDER_ADMIN', 'VIEWER_B_UNDER_ADMIN', ['ADMIN_B1']],
    // Employee: the disabled owner is skipped, then the admin fallback applies.
    ['EMP_B', 'EMP_B', ['ADMIN_B1', 'ADMIN_B2', 'ADMIN_NO_MGR']],
  ];

  it.each(TABLE_B)(
    'tenant B (disabled owner): %s filed by %s resolves to %j (TS and SQL)',
    async (subject, actor, expected) => {
      expect(await ts(b, subject, actor)).toEqual(expected);
      expect(await sql(b, subject, actor)).toEqual(expected);
    },
  );
});
