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
 * Effective-dated structure selection, recovery month filtering (prior is
 * deducted; own-month and future rows are excluded), applied off-cycle line
 * preservation, duplicate active membership dedupe and recovery balances.
 */
const USER = 'user-1',
  MEMBER = 'member-1',
  BASIC = 'basic-1',
  HRA = 'hra-1';
const RECOVERY = 'recovery-1',
  LINE_WAGE = 'line-1';
const offCycleLine = (
  id: string,
  membership_id: string,
  label: string,
  amount: string,
  tag: string,
  status = 'staged',
): Row => ({ id, membership_id, label, amount, tag, status });
const person = (id: string, user: string, patch: Row = {}): Row => ({
  id,
  user_id: user,
  join_date: '2026-01-01',
  exit_date: null,
  employee_code: 'EMP-001',
  uan_number: '100200300',
  esi_number: 'IP-1',
  pf_account_number: 'PF-1',
  users: { name: 'Asha' },
  ...patch,
});
const structure = (effective_from: string, basic: string, hra: string) => ({
  membership_id: MEMBER,
  effective_from,
  lines: [
    { componentId: BASIC, amount: basic },
    { componentId: HRA, amount: hra },
  ],
});
const recovery = (id: string, month_raised: string, amount: string) => ({
  id,
  membership_id: MEMBER,
  month_raised,
  outstanding_amount: amount,
  original_amount: amount,
});
describe('PayrollRunEngineService.executeRun — effective dating and recovery', () => {
  it('uses the latest effective structure, deducts only earlier recovery rows, keeps applied off-cycle earnings and dedupes active memberships', async () => {
    const offCycle = [
      offCycleLine(LINE_WAGE, MEMBER, 'Arrear', '1000.00', 'wage'),
      offCycleLine(
        'line-applied',
        MEMBER,
        'Bonus Applied',
        '400.00',
        'bonus',
        'applied',
      ),
    ];
    const { admin } = makeAdmin({
      rows: {
        payroll_deduction_heads: [],
        payroll_pf_config: [],
        payroll_esi_config: [],
        payroll_esi_exclusions: [],
        memberships: [
          person(MEMBER, USER),
          person('member-dup', USER, {
            employee_code: 'EMP-DUP',
            users: { name: 'Asha Dup' },
          }),
        ],
        salary_structures: [
          structure('2026-04-01', '15000.00', '5000.00'),
          structure('2026-11-01', '18000.00', '3000.00'),
          structure('2026-12-01', '99000.00', '0.00'),
        ],
        salary_components: [
          { id: BASIC, name: 'Basic', is_basic: true },
          { id: HRA, name: 'House rent', is_basic: false },
        ],
        payroll_pf_exclusions: [],
        payroll_run_overrides: [],
        payroll_recovery_lines: [
          recovery(RECOVERY, '2026-10', '500.00'),
          recovery('recovery-own', '2026-11', '300.00'),
          recovery('recovery-future', '2026-12', '400.00'),
        ],
        payroll_off_cycle_lines: offCycle,
        payroll_payslips: [],
      },
      maybeSingle: {
        tenants: { data: { company_name: 'Acme', address: null }, error: null },
      },
      single: { payroll_runs: { data: { initiated_by: OWNER }, error: null } },
    });
    const { pg, queries: pgQueries } = makePg({
      offCycle,
      presentUsers: [USER],
    });
    const { service } = buildEngine(admin, pg);
    await service.executeRun(RUN, TENANT, MONTH);
    const pgQ = (needle: string) =>
      pgQueries.find((q) => q.text.includes(needle));
    const slips = pgQueries.filter((q) =>
      q.text.includes('insert into public.payroll_payslips'),
    );
    expect(slips).toHaveLength(1);
    expect(slips[0].values.slice(26, 41).join('|')).toBe(
      '26|0|26|26|22400.00|0.00|0.00|0.00|0.00|0.00|false|0.00|500.00|500.00|21900.00',
    );
    expect(JSON.parse(slips[0].values[41] as string)).toEqual([
      { name: 'Basic', amount: '18000.00' },
      { name: 'House rent', amount: '3000.00' },
      { name: 'Arrear', amount: '1000.00' },
      { name: 'Bonus Applied', amount: '400.00' },
    ]);
    const dedSources = (
      JSON.parse(slips[0].values[42] as string) as Array<{ source: string }>
    ).map((d) => d.source);
    expect(dedSources.filter((s) => s.startsWith('recovery:'))).toEqual([
      'recovery:2026-10',
    ]);
    expect(
      pgQueries
        .filter((q) => q.text.includes('update public.payroll_recovery_lines'))
        .map((q) => q.values),
    ).toEqual([[TENANT, '0.00', RECOVERY]]);
    expect(pgQ('delete from public.payroll_recovery_lines')?.values).toEqual([
      TENANT,
      MONTH,
    ]);
    expect(pgQ('update public.payroll_off_cycle_lines')?.values[2]).toEqual([
      LINE_WAGE,
    ]);
    const completed = pgQ("status = 'completed'");
    const summary = JSON.parse(completed?.values[1] as string);
    expect(summary).toMatchObject({
      employees: 1,
      payslips: 1,
      offCycle: { staged: 1, applied: 1, orphaned: [] },
      recovery: {
        outstandingBefore: '1200.00',
        outstandingAfter: '400.00',
        raisedThisRun: '0.00',
      },
    });
  });
});
