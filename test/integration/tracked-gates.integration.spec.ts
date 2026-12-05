/**
 * 28-20 — everyone active except the owner is tracked. One company, one member
 * per case, and the EXACT user set each gate lets through.
 *
 *   TRACKED_ACTIVE  = not owner and status 'active'      (invited, removed out)
 *   TRACKED_PRESENT = not owner and status <> 'removed'  (invited in, removed out)
 *
 * Gates run through their real code (repository functions, listCompanyMembers,
 * the SQL approver walk), never a copy of their SQL.
 */
import { createClient } from '@supabase/supabase-js';
import { TrackedFixture, IS_REAL_DB } from '../helpers/tracked-fixture';
import { readEmployee } from '../../src/attendance/enrolments.repository';
import {
  assertEmployeeNotDeactivated,
  countActiveEmployees,
  employeeExistsInTenant,
  findAvailableColleagues,
} from '../../src/attendance/leave.repository';
import { listCompanyMembers } from '../../src/common/members/company-members';

jest.setTimeout(120_000);

const maybeDescribe = IS_REAL_DB ? describe : describe.skip;

maybeDescribe('28-20 tracked gates — exact included sets', () => {
  const fx = new TrackedFixture();
  const everyone = [
    'ADMIN',
    'DEACT',
    'DISABLED',
    'DISABLED_ADMIN',
    'EMP',
    'INVITED',
    'OWNER',
    'REMOVED',
    'VIEWER',
  ];

  beforeAll(async () => {
    await fx.seed({
      OWNER: { role: 'company_admin', owner: true },
      ADMIN: { role: 'company_admin', manager: 'OWNER' },
      VIEWER: { role: 'viewer', manager: 'OWNER' },
      EMP: { role: 'employee', manager: 'OWNER' },
      REMOVED: { role: 'employee', status: 'removed' },
      INVITED: { role: 'employee', status: 'invited', manager: 'OWNER' },
      DEACT: { role: 'employee', status: 'deactivated', manager: 'OWNER' },
      DISABLED: { role: 'employee', manager: 'OWNER', disabled: true },
      DISABLED_ADMIN: {
        role: 'company_admin',
        manager: 'OWNER',
        disabled: true,
      },
    });
  });

  afterAll(async () => {
    if (IS_REAL_DB) await fx.teardown();
  });

  /** Run a per-member gate over everyone; return the names it accepted. */
  const accepted = async (
    gate: (id: string) => Promise<boolean>,
  ): Promise<string[]> => {
    const out: string[] = [];
    for (const k of everyone) if (await gate(fx.ids[k])) out.push(k);
    return out.sort();
  };

  const withTx = async <T>(fn: (tx: any) => Promise<T>): Promise<T> => {
    const tx = await fx.pool.connect();
    try {
      return await fn(tx);
    } finally {
      tx.release();
    }
  };

  it('enrolment lookup (PRESENT, enabled): admin, viewer, employee, invited, deactivated in', async () => {
    const got = await withTx((tx) =>
      accepted(async (id) => (await readEmployee(tx, fx.tenant, id)) !== null),
    );
    // Owner, removed and disabled accounts (admin or not) are out.
    expect(got).toEqual(['ADMIN', 'DEACT', 'EMP', 'INVITED', 'VIEWER']);
  });

  it('enrolment lookup returns the membership status (invited stays distinguishable)', async () => {
    const row = await withTx((tx) =>
      readEmployee(tx, fx.tenant, fx.ids['INVITED']),
    );
    expect(row?.status).toBe('invited');
  });

  it('existence gate (PRESENT, disabled kept): only owner and removed are out', async () => {
    const got = await withTx((tx) =>
      accepted((id) => employeeExistsInTenant(tx, fx.tenant, id)),
    );
    expect(got).toEqual([
      'ADMIN',
      'DEACT',
      'DISABLED',
      'DISABLED_ADMIN',
      'EMP',
      'INVITED',
      'VIEWER',
    ]);
  });

  it('deactivated-409 gate fires for the deactivated member only (never owner, removed, active)', async () => {
    const refused = await withTx((tx) =>
      accepted(async (id) => {
        try {
          await assertEmployeeNotDeactivated(tx, fx.tenant, id);
          return false;
        } catch {
          return true;
        }
      }),
    );
    expect(refused).toEqual(['DEACT']);
  });

  it('headcount (ACTIVE): invited, deactivated, removed and the owner are not counted', async () => {
    // ADMIN, VIEWER, EMP, DISABLED, DISABLED_ADMIN (status active; disabled kept here).
    expect(await withTx((tx) => countActiveEmployees(tx, fx.tenant))).toBe(5);
  });

  it('available colleagues (ACTIVE, subject excluded): admin and viewer are colleagues', async () => {
    const rows = await withTx((tx) =>
      findAvailableColleagues(tx, {
        tenantId: fx.tenant,
        excludeEmployeeId: fx.ids['EMP'],
        anchor: '2030-01-07',
        officeId: null,
        start: '2030-01-07',
        end: '2030-01-07',
      }),
    );
    expect(fx.names(rows.map((r) => r.id))).toEqual([
      'ADMIN',
      'DISABLED',
      'DISABLED_ADMIN',
      'VIEWER',
    ]);
  });

  it('members list excluding the owner (PRESENT): invited and deactivated in; removed and disabled out', async () => {
    const admin = createClient(
      process.env['SUPABASE_URL'] as string,
      process.env['SUPABASE_SERVICE_ROLE_KEY'] as string,
      { auth: { persistSession: false } },
    );
    const members = await listCompanyMembers(admin, fx.tenant, {
      withJobSettings: false,
      excludeOwner: true,
    });
    // A disabled account is left out of every member read (existing rule).
    expect(fx.names(members.map((m) => m.userId))).toEqual([
      'ADMIN',
      'DEACT',
      'EMP',
      'INVITED',
      'VIEWER',
    ]);
  });

  it('leave fallback set (an unassigned employee): active, enabled admins only', async () => {
    await fx.point('EMP', null);
    const { rows } = await fx.pool.query<{ ids: string[] | null }>(
      'select public.attendance_leave_approvers($1, $2, $2) as ids',
      [fx.tenant, fx.ids['EMP']],
    );
    // Viewer and the disabled admin never decide; the owner (an admin) does.
    expect(fx.names(rows[0].ids)).toEqual(['ADMIN', 'OWNER']);
  });

  it('leave route for a tracked admin or viewer: their manager, never themselves', async () => {
    const approvers = async (k: string): Promise<string[] | null> =>
      fx.names(
        (
          await fx.pool.query<{ ids: string[] | null }>(
            'select public.attendance_leave_approvers($1, $2, $2) as ids',
            [fx.tenant, fx.ids[k]],
          )
        ).rows[0].ids,
      );
    expect(await approvers('ADMIN')).toEqual(['OWNER']);
    expect(await approvers('VIEWER')).toEqual(['OWNER']);
    // The owner is not tracked: the employee walk applies and finds no one above.
    expect(await approvers('OWNER')).toEqual(['ADMIN']);
  });
});
