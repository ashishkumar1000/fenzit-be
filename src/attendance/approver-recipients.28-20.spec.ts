import type { PoolClient } from 'pg';
import { readCompanyAdminIds } from './company-admins';
import { autoCancelLeaveForCheckIn } from './check-in-out.leave';
import {
  emitApproverSetChanges,
  readPendingApprovalSnapshots,
  type PendingApprovalSnapshot,
} from './approval-reassignment';
import type { ApprovalTree } from './approval-routing';

/**
 * Plan 28-20 recipients. For an admin/viewer subject every admin-facing
 * notice (leave notice, check-in auto-cancel, fake-location alert: all read
 * `readCompanyAdminIds(subject)`) goes to [nearest active manager, owner],
 * never the subject and never every admin. An employee subject keeps every
 * active admin.
 */

const T = 'tenant-1';
const OWNER = 'owner-0';
const HI = 'admin-hi';
const NEAR = 'admin-near';
const S = 'admin-subject';
const VIEWER = 'viewer-1';
const OTHER = 'admin-other';
const EMP = 'emp-1';

const row = (
  user_id: string,
  manager_id: string | null,
  role: string,
  extra: Record<string, unknown> = {},
) => ({
  user_id,
  manager_id,
  role,
  is_owner: false,
  status: 'active',
  disabled: false,
  ...extra,
});
const base = () => [
  row(OWNER, null, 'company_admin', { is_owner: true }),
  row(HI, OWNER, 'company_admin'),
  row(NEAR, HI, 'company_admin'),
  row(S, NEAR, 'company_admin'),
  row(VIEWER, NEAR, 'viewer'),
  row(OTHER, OWNER, 'company_admin'),
  row(EMP, null, 'employee'),
];

type Q = { sql: string; params?: unknown[] };
function txOver(
  rows: Array<Record<string, unknown>>,
  extra?: (sql: string) => unknown,
) {
  const queries: Q[] = [];
  const tx = {
    query: jest.fn((sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      const custom = extra?.(sql);
      if (custom !== undefined) return Promise.resolve(custom);
      if (sql.includes('m.manager_id') && sql.includes('join public.users u'))
        return Promise.resolve({ rows });
      if (sql.includes("m.role = 'company_admin'"))
        return Promise.resolve({
          rows: rows
            .filter(
              (r) =>
                r.role === 'company_admin' &&
                r.status === 'active' &&
                !r.disabled,
            )
            .map((r) => ({ user_id: r.user_id })),
        });
      return Promise.resolve({ rows: [] });
    }),
  } as unknown as PoolClient;
  return { tx, queries };
}
const sorted = (a: string[]) => [...a].sort();

describe('readCompanyAdminIds for an admin/viewer subject (28-20)', () => {
  it('is [nearest manager, owner], never the subject, never every admin', async () => {
    const ids = await readCompanyAdminIds(txOver(base()).tx, T, S);
    expect(sorted(ids)).toEqual(sorted([NEAR, OWNER]));
    expect(ids).not.toContain(S);
    expect(ids).not.toContain(HI);
    expect(ids).not.toContain(OTHER);
  });

  it('a viewer subject gets the same recipients', async () => {
    const ids = await readCompanyAdminIds(txOver(base()).tx, T, VIEWER);
    expect(sorted(ids)).toEqual(sorted([NEAR, OWNER]));
  });

  it('no manager: only the owner', async () => {
    const rows = base().map((r) =>
      r.user_id === S ? { ...r, manager_id: null } : r,
    );
    expect(await readCompanyAdminIds(txOver(rows).tx, T, S)).toEqual([OWNER]);
  });

  it('manager is the owner: listed once', async () => {
    const rows = base().map((r) =>
      r.user_id === S ? { ...r, manager_id: OWNER } : r,
    );
    expect(await readCompanyAdminIds(txOver(rows).tx, T, S)).toEqual([OWNER]);
  });

  it('inactive nearest manager is skipped to the next active one (plus owner)', async () => {
    const rows = base().map((r) =>
      r.user_id === NEAR ? { ...r, status: 'removed' } : r,
    );
    expect(sorted(await readCompanyAdminIds(txOver(rows).tx, T, S))).toEqual(
      sorted([HI, OWNER]),
    );
  });

  it('owner disabled: the manager alone; owner disabled and no manager: nobody', async () => {
    const off = base().map((r) =>
      r.user_id === OWNER ? { ...r, disabled: true } : r,
    );
    expect(await readCompanyAdminIds(txOver(off).tx, T, S)).toEqual([NEAR]);
    const none = off.map((r) =>
      r.user_id === S ? { ...r, manager_id: null } : r,
    );
    expect(await readCompanyAdminIds(txOver(none).tx, T, S)).toEqual([]);
  });

  it('a corrupt loop never yields the subject; the owner still hears of it', async () => {
    const rows = [
      row(OWNER, null, 'company_admin', { is_owner: true }),
      row(S, NEAR, 'company_admin'),
      row(NEAR, S, 'company_admin', { status: 'deactivated' }),
    ];
    const ids = await readCompanyAdminIds(txOver(rows).tx, T, S);
    expect(ids).not.toContain(S);
    expect(ids).toEqual([OWNER]);
  });

  it('subject id casing does not leak the subject into the list', async () => {
    const rows = [
      row(OWNER, null, 'company_admin', { is_owner: true }),
      row(S, S, 'company_admin'),
    ];
    const ids = await readCompanyAdminIds(txOver(rows).tx, T, S.toUpperCase());
    expect(ids.map((i) => i.toLowerCase())).not.toContain(S);
  });
});

describe('readCompanyAdminIds for everyone else (28-20)', () => {
  it('an employee subject keeps every active admin', async () => {
    const ids = await readCompanyAdminIds(txOver(base()).tx, T, EMP);
    expect(sorted(ids)).toEqual(sorted([OWNER, HI, NEAR, S, OTHER]));
  });

  it('no subject keeps every active admin', async () => {
    const ids = await readCompanyAdminIds(txOver(base()).tx, T);
    expect(sorted(ids)).toEqual(sorted([OWNER, HI, NEAR, S, OTHER]));
  });
});

describe('check-in auto-cancel notice for an admin subject (28-20)', () => {
  async function recipientsFor(subject: string) {
    const { tx, queries } = txOver(base(), (sql) => {
      if (sql.includes('from public.leave_request_days d'))
        return {
          rows: [
            {
              state: 'approved',
              part: 'full_day',
              leave_request_db_id: 'req-db',
              request_id: 'req-1',
            },
          ],
        };
      if (sql.includes('payroll_month_locks')) return { rows: [] };
      if (sql.includes('update public.leave_request_days'))
        return { rows: [{ leave_date: '2026-10-01' }] };
      if (sql.includes('select u.name')) return { rows: [{ name: 'Subj' }] };
      return undefined;
    });
    await autoCancelLeaveForCheckIn(tx, {
      tenantId: T,
      employeeId: subject,
      workDate: '2026-10-01',
    });
    return queries
      .filter((q) => q.sql.includes('insert into public.notifications'))
      .map((q) => q.params?.[1] as string);
  }

  it('notifies [nearest manager, owner] and never the subject', async () => {
    const got = await recipientsFor(S);
    expect(sorted(got)).toEqual(sorted([NEAR, OWNER]));
    expect(got).not.toContain(S);
  });

  it('an employee subject still notifies every active admin', async () => {
    expect(sorted(await recipientsFor(EMP))).toEqual(
      sorted([OWNER, HI, NEAR, S, OTHER]),
    );
  });
});

describe('reassignment notices for an admin requester (28-20)', () => {
  const REQ_DB = '11111111-1111-4111-8111-111111111111';
  const snap = (approvers: string[]): PendingApprovalSnapshot => ({
    requestDbId: REQ_DB,
    requestKey: 'key-1',
    employeeName: 'Subj',
    startDate: '2026-10-01',
    endDate: '2026-10-02',
    approvers,
  });
  const treeOf = (rows: ReturnType<typeof base>): ApprovalTree =>
    new Map(
      rows.map((r) => [
        r.user_id,
        {
          userId: r.user_id,
          managerId: r.manager_id,
          role: r.role,
          isOwner: r.is_owner,
          status: r.status,
          disabled: r.disabled,
        },
      ]),
    ) as ApprovalTree;
  const events = (queries: Q[]) =>
    queries
      .filter((q) => q.sql.includes('insert into public.notifications'))
      .map((q) => [q.params?.[2], q.params?.[1]]);

  it('re-pointing an admin from N to M: approver_added to M, approver_removed to N', async () => {
    const N = NEAR;
    const M = OTHER;
    const { tx, queries } = txOver(base());
    await emitApproverSetChanges(
      tx,
      T,
      new Map([[REQ_DB, snap([N])]]),
      new Map([[REQ_DB, snap([M])]]),
      treeOf(base()),
    );
    expect(events(queries)).toEqual([
      ['leave.approver_added', M],
      ['leave.approver_removed', N],
    ]);
  });

  it('a previous approver who is no longer active gets no removed notice', async () => {
    const rows = base().map((r) =>
      r.user_id === NEAR ? { ...r, status: 'removed' } : r,
    );
    const { tx, queries } = txOver(rows);
    await emitApproverSetChanges(
      tx,
      T,
      new Map([[REQ_DB, snap([NEAR])]]),
      new Map([[REQ_DB, snap([HI])]]),
      treeOf(rows),
    );
    expect(events(queries)).toEqual([['leave.approver_added', HI]]);
  });

  it('an unchanged set writes nothing', async () => {
    const { tx, queries } = txOver(base());
    await emitApproverSetChanges(
      tx,
      T,
      new Map([[REQ_DB, snap([NEAR])]]),
      new Map([[REQ_DB, snap([NEAR])]]),
      treeOf(base()),
    );
    expect(events(queries)).toEqual([]);
  });

  it('the snapshot of an admin requester holds the set member only (owner is an override, not a notified approver)', async () => {
    const { tx } = txOver(base(), (sql) =>
      sql.includes('from public.leave_requests r')
        ? {
            rows: [
              {
                id: REQ_DB,
                request_id: 'key-1',
                employee_id: S,
                created_by: S,
                start_date: '2026-10-01',
                end_date: '2026-10-02',
                employee_name: 'Subj',
              },
            ],
          }
        : undefined,
    );
    const snaps = await readPendingApprovalSnapshots(tx, T, [S]);
    expect(snaps.get(REQ_DB)?.approvers).toEqual([NEAR]);
  });

  it('a removed or disabled requester has no snapshot', async () => {
    const rows = base().map((r) =>
      r.user_id === S ? { ...r, disabled: true } : r,
    );
    const { tx } = txOver(rows, (sql) =>
      sql.includes('from public.leave_requests r')
        ? {
            rows: [
              {
                id: REQ_DB,
                request_id: 'k',
                employee_id: S,
                created_by: S,
                start_date: '2026-10-01',
                end_date: '2026-10-01',
                employee_name: 'x',
              },
            ],
          }
        : undefined,
    );
    expect((await readPendingApprovalSnapshots(tx, T, [S])).size).toBe(0);
  });
});
