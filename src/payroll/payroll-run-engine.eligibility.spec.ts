import {
  buildEngine,
  EMPTY_ROWS,
  makeAdmin,
  makePg,
  MONTH,
  OWNER,
  RUN,
  TENANT,
  type AdminCfg,
  type PgCfg,
  type Row,
} from './payroll-run-engine-test-builder';
/**
 * Run-engine eligibility wiring: PF/ESI owner exclusions affect only the
 * excluded employee, unpaid approved leave reduces LOP/paid days and gross,
 * and an invalid stored structure fails the run with payroll.run_failed.
 */
const BASIC = 'basic-1';
const person = (id: string, user: string, patch: Row = {}): Row => ({
  id,
  user_id: user,
  join_date: '2026-01-01',
  exit_date: null,
  employee_code: id,
  pan: 'PAN',
  uan_number: 'UAN',
  esi_number: 'IP',
  pf_account_number: 'PF',
  users: { name: `Name ${id}` },
  ...patch,
});
const structure = (membership_id: string, lines: Row[]): Row => ({
  membership_id,
  effective_from: '2026-04-01',
  lines,
});
const claimed = {
  payroll_runs: { data: { initiated_by: OWNER }, error: null },
};
const tenant = {
  tenants: { data: { company_name: 'Acme', address: null }, error: null },
};
function build(rows: AdminCfg['rows'], pgCfg: PgCfg) {
  const {
    admin,
    queries: adminQueries,
    rpc,
  } = makeAdmin({
    rows,
    single: claimed,
    maybeSingle: tenant,
  });
  const { pg, queries: pgQueries } = makePg(pgCfg);
  const { service } = buildEngine(admin, pg);
  return { service, pgQueries, adminQueries, rpc };
}
describe('PayrollRunEngineService.executeRun — eligibility variants', () => {
  it('zeroes PF and ESI only for the excluded member and leaves the other employee unaffected', async () => {
    const esiConfig = {
      effective_from: '2026-04-01',
      covered: true,
      employee_rate: 0.75,
      employer_rate: 3.25,
      wage_ceiling: 21000,
      daily_wage_exemption: 176,
      wage_base: 'basic',
      rounding: 'up',
      updated_at: '2026-04-01T00:00:00Z',
    };
    const memberRows = {
      ...EMPTY_ROWS,
      payroll_pf_config: [{ effective_from: '2026-04-01', covered: true }],
      payroll_esi_config: [esiConfig],
      payroll_esi_exclusions: [{ membership_id: 'm-ex' }],
      payroll_pf_exclusions: [
        { membership_id: 'm-ex', excluded: true },
        { membership_id: 'm-keep', excluded: false },
      ],
      memberships: [person('m-ex', 'u-ex'), person('m-keep', 'u-keep')],
      salary_structures: [
        structure('m-ex', [{ componentId: BASIC, amount: '15000.00' }]),
        structure('m-keep', [{ componentId: BASIC, amount: '15000.00' }]),
      ],
      salary_components: [{ id: BASIC, name: 'Basic', is_basic: true }],
    };
    const t = build(memberRows, { presentUsers: ['u-ex', 'u-keep'] });
    await t.service.executeRun(RUN, TENANT, MONTH);
    const slips = t.pgQueries.filter((q) =>
      q.text.includes('insert into public.payroll_payslips'),
    );
    const byMember = new Map(
      slips.map((s) => [s.values[1], s.values.slice(31, 36).join('|')]),
    );
    expect(byMember.get('m-ex')).toBe('0.00|0.00|0.00|0.00|0.00');
    expect(byMember.get('m-keep')).toBe(
      '1800.00|1800.00|113.00|488.00|15000.00',
    );
  });
  it('reduces paid days and gross by unpaid approved leave (full day + half day)', async () => {
    const memberRows = {
      ...EMPTY_ROWS,
      memberships: [person('m-leave', 'u-leave')],
      salary_structures: [
        structure('m-leave', [{ componentId: BASIC, amount: '15000.00' }]),
      ],
      salary_components: [{ id: BASIC, name: 'Basic', is_basic: true }],
    };
    const leave = (leave_date: string, part: string) => ({
      employee_id: 'u-leave',
      leave_date,
      part,
    });
    const t = build(memberRows, {
      presentUsers: ['u-leave'],
      unpaidLeaves: [
        leave('2026-11-05', 'full_day'),
        leave('2026-11-06', 'first_half'),
      ],
    });
    await t.service.executeRun(RUN, TENANT, MONTH);
    const slip = t.pgQueries.find((q) =>
      q.text.includes('insert into public.payroll_payslips'),
    );
    expect(slip?.values[26]).toBe(26);
    expect(slip?.values[27]).toBe(1.5);
    expect(slip?.values[28]).toBe(24.5);
    expect(slip?.values[30]).toBe('14134.62');
  });
  it('fails the run and audits payroll.run_failed when a stored structure no longer evaluates', async () => {
    const memberRows = {
      ...EMPTY_ROWS,
      memberships: [person('m-bad', 'u-bad')],
      salary_structures: [
        structure('m-bad', [
          {
            componentId: BASIC,
            formula: { kind: 'component', componentId: 'missing' },
          },
        ]),
      ],
      salary_components: [{ id: BASIC, name: 'Basic', is_basic: true }],
    };
    const t = build(memberRows, { presentUsers: ['u-bad'] });
    await expect(t.service.executeRun(RUN, TENANT, MONTH)).rejects.toThrow(
      'no longer evaluates',
    );
    const failed = t.adminQueries
      .filter((q) => q.action === 'update' && q.payload)
      .at(-1);
    expect(failed?.payload).toMatchObject({
      status: 'failed',
      error_message: expect.stringContaining('no longer evaluates'),
    });
    expect(t.rpc).toHaveBeenCalledWith(
      'write_audit_row',
      expect.objectContaining({
        p_action: 'payroll.run_failed',
        p_details: expect.objectContaining({
          reason: expect.stringContaining('no longer evaluates'),
        }),
      }),
    );
  });
});
