/**
 * 28-20 §3 — manager pointers for tracked admins/viewers: backfill, promotion
 * and demotion, removal of an admin manager.
 *
 * Everything that WRITES runs inside a transaction that is rolled back, against
 * this suite's own throwaway tenants. The real helpers (`defaultPointerFor`,
 * `nextManagerForReports`, `resolveLeaveRoute`, `authoritySetFor`) are called;
 * the UPDATE statements are replays of the ones in members.service.ts
 * (changeRole) and member-remove.ts, and of the plan's backfill rule.
 *
 * NOTE: the migration 20261205072005 carries NO data backfill (data is dummy,
 * pre-launch); the backfill replayed here is the rule stated in plan §3:
 * "point only to the active, enabled owner; if none, leave null".
 */
import type { PoolClient } from 'pg';
import {
  TrackedFixture,
  IS_REAL_DB,
  type SeedMember,
} from '../helpers/tracked-fixture';
import {
  resolveLeaveRoute,
  loadApprovalTree,
} from '../../src/attendance/approval-routing';
import { authoritySetFor } from '../../src/members/authority-set';
import {
  defaultPointerFor,
  nextManagerForReports,
} from '../../src/members/manager-pointer';

jest.setTimeout(120_000);

const maybeDescribe = IS_REAL_DB ? describe : describe.skip;

const m = (
  role: SeedMember['role'],
  manager: string | null,
  extra: Partial<SeedMember> = {},
): SeedMember => ({
  role,
  manager,
  ...extra,
});

/** Run `fn` in a transaction that is always rolled back. */
async function rolledBack<T>(
  fx: TrackedFixture,
  fn: (tx: PoolClient) => Promise<T>,
): Promise<T> {
  const tx = await fx.pool.connect();
  try {
    await tx.query('begin');
    return await fn(tx);
  } finally {
    await tx.query('rollback');
    tx.release();
  }
}

const pointerOf = async (
  tx: PoolClient,
  fx: TrackedFixture,
  key: string,
): Promise<string | null> => {
  const { rows } = await tx.query<{ manager_id: string | null }>(
    'select manager_id from public.memberships where tenant_id = $1 and user_id = $2',
    [fx.tenant, fx.ids[key]],
  );
  const id = rows[0].manager_id;
  return id === null ? null : (fx.names([id]) as string[])[0];
};

const approversOf = async (
  tx: PoolClient,
  fx: TrackedFixture,
  key: string,
): Promise<string[] | null> => {
  const route = await resolveLeaveRoute(
    tx,
    fx.tenant,
    fx.ids[key],
    fx.ids[key],
  );
  const set = route.set;
  if (set.kind === 'single') return fx.names([set.userId]);
  if (set.kind === 'fallback') return fx.names(set.userIds);
  return null;
};

/** The plan §3 backfill: tracked non-owner members with no pointer -> the active, enabled owner. */
const BACKFILL = `
  update public.memberships t
     set manager_id = o.user_id
    from (select mm.user_id
            from public.memberships mm
            join public.users u on u.id = mm.user_id
           where mm.tenant_id = $1 and mm.is_owner and mm.status = 'active' and not u.disabled) o
   where t.tenant_id = $1 and not t.is_owner and t.status <> 'removed'
     and t.role in ('company_admin', 'viewer') and t.manager_id is null`;

maybeDescribe('28-20 backfill and pointer defaults', () => {
  const disabledOwner = new TrackedFixture();
  const liveOwner = new TrackedFixture();
  const flat: Record<string, SeedMember> = {
    OWNER: m('company_admin', null, { owner: true }),
    A: m('company_admin', null),
    B: m('company_admin', null),
    V: m('viewer', null),
  };

  beforeAll(async () => {
    await disabledOwner.seed({
      ...flat,
      OWNER: { ...flat['OWNER'], disabled: true },
    });
    await liveOwner.seed(flat);
  });
  afterAll(async () => {
    if (!IS_REAL_DB) return;
    await disabledOwner.teardown();
    await liveOwner.teardown();
  });

  it('backfill with a healthy owner points every pointer-less admin and viewer at the owner', async () => {
    await rolledBack(liveOwner, async (tx) => {
      await tx.query(BACKFILL, [liveOwner.tenant]);
      for (const k of ['A', 'B', 'V'])
        expect(await pointerOf(tx, liveOwner, k)).toBe('OWNER');
      expect(await pointerOf(tx, liveOwner, 'OWNER')).toBeNull();
    });
  });

  it('backfill with a DISABLED owner changes nothing: no A<->B loop is invented', async () => {
    await rolledBack(disabledOwner, async (tx) => {
      const res = await tx.query(BACKFILL, [disabledOwner.tenant]);
      expect(res.rowCount).toBe(0);
      for (const k of ['A', 'B', 'V'])
        expect(await pointerOf(tx, disabledOwner, k)).toBeNull();
    });
  });

  it('a rolled-back run leaves the committed rows untouched', async () => {
    const { rows } = await liveOwner.pool.query(
      'select 1 from public.memberships where tenant_id = $1 and manager_id is not null',
      [liveOwner.tenant],
    );
    expect(rows).toEqual([]);
  });

  it('default pointers under a disabled owner: A takes B, then B is refused A (no loop)', async () => {
    await rolledBack(disabledOwner, async (tx) => {
      const forA = await defaultPointerFor(
        tx,
        disabledOwner.tenant,
        disabledOwner.ids['A'],
      );
      expect(disabledOwner.names([forA as string])).toEqual(['B']);
      await tx.query(
        'update public.memberships set manager_id = $3 where tenant_id = $1 and user_id = $2',
        [disabledOwner.tenant, disabledOwner.ids['A'], forA],
      );
      // B -> A would close A -> B -> A: the helper leaves B unassigned instead.
      expect(
        await defaultPointerFor(
          tx,
          disabledOwner.tenant,
          disabledOwner.ids['B'],
        ),
      ).toBeNull();
    });
  });

  it('default pointer for a viewer is the owner (never the subject)', async () => {
    await rolledBack(liveOwner, async (tx) => {
      const forV = await defaultPointerFor(
        tx,
        liveOwner.tenant,
        liveOwner.ids['V'],
      );
      expect(liveOwner.names([forV as string])).toEqual(['OWNER']);
    });
  });
});

maybeDescribe(
  '28-20 promote, demote and remove with reports and pending leave',
  () => {
    const fx = new TrackedFixture();
    let probeDate = '';

    const pending = async (key: string): Promise<void> => {
      const id = (
        await fx.pool.query<{ id: string }>(
          `insert into public.leave_requests
           (tenant_id, employee_id, request_id, start_date, end_date, part, reason, created_by)
         values ($1, $2, gen_random_uuid(), $3, $3, 'full_day', 'probe leave', $2) returning id`,
          [fx.tenant, fx.ids[key], probeDate],
        )
      ).rows[0].id;
      await fx.pool.query(
        `insert into public.leave_request_days (tenant_id, leave_request_id, employee_id, leave_date, state)
       values ($1, $2, $3, $4, 'pending')`,
        [fx.tenant, id, fx.ids[key], probeDate],
      );
    };

    const pendingCount = async (key: string): Promise<number> =>
      Number(
        (
          await fx.pool.query(
            `select count(*)::int as n from public.leave_request_days
            where tenant_id = $1 and employee_id = $2 and state = 'pending'`,
            [fx.tenant, fx.ids[key]],
          )
        ).rows[0].n,
      );

    beforeAll(async () => {
      probeDate = (
        await fx.pool.query<{ d: string }>(
          "select (now() at time zone 'Asia/Kolkata')::date::text as d",
        )
      ).rows[0].d;
      await fx.seed({
        OWNER: m('company_admin', null, { owner: true }),
        MGR: m('employee', 'OWNER'),
        EMP: m('employee', 'MGR'), // will be promoted
        EMP_REPORT: m('employee', 'EMP'),
        LONER: m('employee', null), // promoted with no pointer at all
        ADM: m('company_admin', 'OWNER'), // will be demoted
        ADM_REPORT: m('employee', 'ADM'),
        BOSS: m('company_admin', 'OWNER'), // will be removed
        BOSS_ADMIN_REPORT: m('company_admin', 'BOSS'),
        BOSS_VIEWER_REPORT: m('viewer', 'BOSS'),
        BOSS_EMP_REPORT: m('employee', 'BOSS'),
        LOW: m('employee', 'BOSS_ADMIN_REPORT'),
      });
      for (const k of [
        'EMP',
        'EMP_REPORT',
        'ADM',
        'BOSS_ADMIN_REPORT',
        'LONER',
      ])
        await pending(k);
    });
    afterAll(async () => {
      if (IS_REAL_DB) await fx.teardown();
    });

    it('promoting an employee with a manager keeps the pointer; the pending leave stays with the same decider', async () => {
      await rolledBack(fx, async (tx) => {
        expect(await approversOf(tx, fx, 'EMP')).toEqual(['MGR']);
        // changeRole: role updated, manager_id = coalesce(manager_id, default) -> unchanged.
        await tx.query(
          `update public.memberships set role = 'company_admin', manager_id = coalesce(manager_id, $3::uuid)
          where tenant_id = $1 and user_id = $2`,
          [
            fx.tenant,
            fx.ids['EMP'],
            await defaultPointerFor(tx, fx.tenant, fx.ids['EMP']),
          ],
        );
        expect(await pointerOf(tx, fx, 'EMP')).toBe('MGR');
        expect(await approversOf(tx, fx, 'EMP')).toEqual(['MGR']);
        // Their report is now under an admin node: the employee walk stops at them.
        expect(await approversOf(tx, fx, 'EMP_REPORT')).toEqual(['EMP']);
      });
      expect(await pendingCount('EMP')).toBe(1);
      expect(await pendingCount('EMP_REPORT')).toBe(1);
    });

    it('promoting a pointer-less employee defaults to the owner, never into their own branch', async () => {
      await rolledBack(fx, async (tx) => {
        const pointer = await defaultPointerFor(tx, fx.tenant, fx.ids['LONER']);
        expect(fx.names([pointer as string])).toEqual(['OWNER']);
        await tx.query(
          `update public.memberships set role = 'company_admin', manager_id = coalesce(manager_id, $3::uuid)
          where tenant_id = $1 and user_id = $2`,
          [fx.tenant, fx.ids['LONER'], pointer],
        );
        expect(await approversOf(tx, fx, 'LONER')).toEqual(['OWNER']);
        const tree = await loadApprovalTree(tx, fx.tenant);
        expect(authoritySetFor(tree, fx.ids['LONER'])).toEqual([
          fx.ids['OWNER'],
        ]);
      });
      expect(await pendingCount('LONER')).toBe(1);
    });

    it('demoting an admin keeps the pointer and the pending leave; reports stay under them', async () => {
      await rolledBack(fx, async (tx) => {
        expect(await approversOf(tx, fx, 'ADM')).toEqual(['OWNER']);
        await tx.query(
          `update public.memberships set role = 'employee', manager_id = coalesce(manager_id, $3::uuid)
          where tenant_id = $1 and user_id = $2`,
          [
            fx.tenant,
            fx.ids['ADM'],
            await defaultPointerFor(tx, fx.tenant, fx.ids['ADM']),
          ],
        );
        expect(await pointerOf(tx, fx, 'ADM')).toBe('OWNER');
        expect(await approversOf(tx, fx, 'ADM')).toEqual(['OWNER']);
        expect(await pointerOf(tx, fx, 'ADM_REPORT')).toBe('ADM');
        // Employee walk: the demoted ADM is the nearest active manager of their report.
        expect(await approversOf(tx, fx, 'ADM_REPORT')).toEqual(['ADM']);
      });
      expect(await pendingCount('ADM')).toBe(1);
    });

    it('removing an admin manager re-parents every report and re-routes their leave', async () => {
      await rolledBack(fx, async (tx) => {
        expect(await approversOf(tx, fx, 'BOSS_ADMIN_REPORT')).toEqual([
          'BOSS',
        ]);
        const next = await nextManagerForReports(
          tx,
          fx.tenant,
          fx.ids['BOSS'],
          fx.ids['OWNER'],
        );
        expect(fx.names([next as string])).toEqual(['OWNER']);
        // member-remove.ts: reports first, then the leaver goes (pointer nulled).
        await tx.query(
          `update public.memberships set manager_id = $3
          where tenant_id = $1 and manager_id = $2 and status <> 'removed'`,
          [fx.tenant, fx.ids['BOSS'], next],
        );
        await tx.query(
          `update public.memberships set status = 'removed', manager_id = null
          where tenant_id = $1 and user_id = $2`,
          [fx.tenant, fx.ids['BOSS']],
        );
        for (const k of [
          'BOSS_ADMIN_REPORT',
          'BOSS_VIEWER_REPORT',
          'BOSS_EMP_REPORT',
        ]) {
          expect(await pointerOf(tx, fx, k)).toBe('OWNER');
          expect(await approversOf(tx, fx, k)).toEqual(['OWNER']);
        }
        expect(await approversOf(tx, fx, 'LOW')).toEqual(['BOSS_ADMIN_REPORT']);
        // The removed admin answers to the owner only (decision G).
        const tree = await loadApprovalTree(tx, fx.tenant);
        expect(authoritySetFor(tree, fx.ids['BOSS'])).toEqual([
          fx.ids['OWNER'],
        ]);
      });
      expect(await pendingCount('BOSS_ADMIN_REPORT')).toBe(1);
    });
  },
);

maybeDescribe(
  '28-20 removal of an admin manager under a disabled owner',
  () => {
    const fx = new TrackedFixture();

    beforeAll(async () => {
      await fx.seed({
        OWNER: m('company_admin', null, { owner: true, disabled: true }),
        X: m('company_admin', 'OWNER'), // removed
        Y: m('company_admin', 'X'), // X's report
        Z: m('company_admin', 'OWNER'),
      });
    });
    afterAll(async () => {
      if (IS_REAL_DB) await fx.teardown();
    });

    it('reports go to another live admin, never back into the leaver branch; no loop', async () => {
      await rolledBack(fx, async (tx) => {
        // X's manager (the disabled owner) cannot serve: fall to the default manager.
        const next = await nextManagerForReports(
          tx,
          fx.tenant,
          fx.ids['X'],
          fx.ids['OWNER'],
        );
        expect(fx.names([next as string])).toEqual(['Z']);
        await tx.query(
          `update public.memberships set manager_id = $3
          where tenant_id = $1 and manager_id = $2 and status <> 'removed'`,
          [fx.tenant, fx.ids['X'], next],
        );
        await tx.query(
          `update public.memberships set status = 'removed', manager_id = null where tenant_id = $1 and user_id = $2`,
          [fx.tenant, fx.ids['X']],
        );
        expect(await pointerOf(tx, fx, 'Y')).toBe('Z');
        expect(await approversOf(tx, fx, 'Y')).toEqual(['Z']);
        // Z has only the disabled owner above: nobody reachable, so the request waits.
        expect(await approversOf(tx, fx, 'Z')).toBeNull();
      });
    });

    it('removing the only live admin above leaves the report unassigned, never a self-pointer', async () => {
      await rolledBack(fx, async (tx) => {
        await tx.query(
          `update public.memberships set status = 'removed', manager_id = null where tenant_id = $1 and user_id = $2`,
          [fx.tenant, fx.ids['Z']],
        );
        // Y's chain holds X (live). Removing X now: only the disabled owner is left.
        const next = await nextManagerForReports(
          tx,
          fx.tenant,
          fx.ids['X'],
          fx.ids['OWNER'],
        );
        expect(next).toBeNull();
      });
    });
  },
);
