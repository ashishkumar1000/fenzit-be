import {
  buildEngine,
  makeAdmin,
  makePg,
  MONTH,
  OWNER,
  RUN,
  TENANT,
  type Row,
} from './payroll-run-engine-test-builder';

/**
 * The run executor's skip and carry boundaries: missing join date, no
 * effective structure, an employment window outside the month, an employee
 * never enrolled; an excess head carried to next month's recovery ledger; a
 * leaver's final run reporting the uncollected amount instead of raising an
 * uncollectable row.
 */
const FULL = 'm1',
  FINAL = 'm2',
  NOJOIN = 'm3',
  NOSTRUCT = 'm4',
  FUTURE = 'm5',
  NEVER = 'm6';
const BASIC = 'basic-1',
  RECOVERY = 'recovery-1';
describe('PayrollRunEngineService.executeRun — skips, carry and final run', () => {
  it('reports every skip reason, raises the non-leaver excess once, and warns instead of raising for a leaver’s final run', async () => {
    const person = (id: string, user: string, patch: Row = {}): Row => ({
      id,
      user_id: user,
      join_date: '2026-01-01',
      exit_date: null,
      employee_code: id,
      pan: 'PAN',
      uan_number: null,
      esi_number: null,
      pf_account_number: null,
      users: { name: `Name ${id}` },
      ...patch,
    });
    const finalUser = 'user-final';
    const { admin, rpc } = makeAdmin({
      rows: {
        payroll_deduction_heads: [
          {
            name: 'advance',
            kind: 'fixed',
            amount: '25000',
            basis: null,
            effective_from: '2026-04-01',
            active: true,
          },
        ],
        payroll_pf_config: [],
        payroll_esi_config: [],
        payroll_esi_exclusions: [],
        memberships: [
          person(FULL, 'user-full'),
          person(FINAL, finalUser, { exit_date: '2026-11-15' }),
          person(NOJOIN, 'user-nojoin', { join_date: null }),
          person(NOSTRUCT, 'user-nostruct'),
          person(FUTURE, 'user-future', { join_date: '2026-12-15' }),
          person(NEVER, 'user-never'),
        ],
        salary_structures: [FULL, FINAL, FUTURE, NEVER].map(
          (membership_id) => ({
            membership_id,
            effective_from: '2026-04-01',
            lines: [{ componentId: BASIC, amount: '15000.00' }],
          }),
        ),
        salary_components: [{ id: BASIC, name: 'Basic', is_basic: true }],
        payroll_pf_exclusions: [],
        payroll_run_overrides: [],
        payroll_recovery_lines: [
          {
            id: RECOVERY,
            membership_id: FINAL,
            month_raised: '2026-10',
            outstanding_amount: '100.00',
            original_amount: '100.00',
          },
        ],
        payroll_off_cycle_lines: [],
        payroll_payslips: [],
      },
      maybeSingle: {
        tenants: { data: { company_name: 'Acme', address: null }, error: null },
      },
      single: { payroll_runs: { data: { initiated_by: OWNER }, error: null } },
    });
    const { pg, queries: pgQueries } = makePg({
      presentUsers: ['user-full', finalUser],
    });
    const { service } = buildEngine(admin, pg);

    await service.executeRun(RUN, TENANT, MONTH);

    const completed = pgQueries.find((q) =>
      q.text.includes("status = 'completed'"),
    );
    const summary = JSON.parse(completed?.values[1] as string) as {
      skips: Array<{ reason: string }>;
      warnings: string[];
      payslips: number;
      recovery: { raisedThisRun: string };
    };
    expect(summary.payslips).toBe(2);
    expect(summary.skips.map((s) => s.reason).sort()).toEqual([
      'empty_window',
      'missing_join_date',
      'never_enrolled',
      'not_configured',
    ]);
    expect(summary.recovery.raisedThisRun).toBe('10000.00');
    expect(
      summary.warnings.some((w) => w.includes('reported for final settlement')),
    ).toBe(true);
    expect(
      summary.warnings.some((w) =>
        w.includes('earlier recovery remains outstanding'),
      ),
    ).toBe(true);
    const slips = pgQueries.filter((q) =>
      q.text.includes('insert into public.payroll_payslips'),
    );
    expect(slips.map((s) => s.values[5])).toEqual([
      'PS-2026-11-0001',
      'PS-2026-11-0002',
    ]);
    const inserted = pgQueries.filter((q) =>
      q.text.includes('insert into public.payroll_recovery_lines'),
    );
    expect(inserted).toHaveLength(1);
    expect(inserted[0].values).toEqual([TENANT, FULL, MONTH, '10000.00']);
    const deleteIdx = pgQueries.findIndex((q) =>
      q.text.includes('delete from public.payroll_recovery_lines'),
    );
    expect(pgQueries[deleteIdx].values).toEqual([TENANT, MONTH]);
    expect(deleteIdx).toBeLessThan(pgQueries.indexOf(inserted[0]));
    const carried = rpc.mock.calls.find(
      (c) => (c[1] as Row).p_action === 'payroll.recovery_carried',
    );
    expect(carried?.[1]).toMatchObject({
      p_details: { month: MONTH, membershipId: FULL, amount: '10000.00' },
    });
  });
});
