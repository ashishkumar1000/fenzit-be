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
 * Complete run path with PF/ESI/TDS overrides, head, prior recovery row,
 * staged off-cycle lines, superseded-PDF cleanup, auto-approval and audit,
 * plus representative admin filter and pg tenant-scoping assertions.
 */
const USER = 'user-1',
  MEMBER = 'member-1',
  ORPHAN = 'orphan-1',
  BASIC = 'basic-1',
  HRA = 'hra-1';
const RECOVERY = 'recovery-1',
  DESTROYED = 'destroyed-1',
  LINE_WAGE = 'line-1',
  LINE_REC = 'line-2',
  LINE_ORPHAN = 'line-3';
const offCycleLine = (
  id: string,
  membership_id: string,
  label: string,
  amount: string,
  tag: string,
): Row => ({ id, membership_id, label, amount, tag, status: 'staged' });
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
const override = (field: string, amount: string) => ({
  membership_id: MEMBER,
  field,
  amount,
});
describe('PayrollRunEngineService.executeRun — complete run', () => {
  it('writes payslips with PF/ESI/TDS overrides (PF employer mirrors the employee override, ESI employer stays computed), head, prior recovery and off-cycle lines, cleans superseded PDFs, auto-approves the owner and audits', async () => {
    const offCycle = [
      offCycleLine(LINE_WAGE, MEMBER, 'Arrear', '1000.00', 'wage'),
      offCycleLine(LINE_REC, MEMBER, 'Damage', '-200.00', 'bonus'),
      offCycleLine(LINE_ORPHAN, ORPHAN, 'Bonus', '300.00', 'bonus'),
    ];
    const { admin, queries, rpc } = makeAdmin({
      rows: {
        payroll_deduction_heads: [
          {
            name: 'prof_tax',
            kind: 'percent',
            amount: '5',
            basis: 'basic',
            effective_from: '2026-04-01',
            active: true,
          },
        ],
        payroll_pf_config: [{ effective_from: '2026-04-01', covered: true }],
        payroll_esi_config: [
          {
            effective_from: '2026-04-01',
            covered: true,
            employee_rate: 0.75,
            employer_rate: 3.25,
            wage_ceiling: 21000,
            daily_wage_exemption: 176,
            wage_base: 'basic',
            rounding: 'up',
            updated_at: '2026-04-01T00:00:00Z',
          },
        ],
        payroll_esi_exclusions: [],
        memberships: (q) =>
          q.selectStr.startsWith('id, users')
            ? [{ id: ORPHAN, users: { name: 'Gone' } }]
            : [person(MEMBER, USER)],
        salary_structures: [structure('2026-04-01', '15000.00', '5000.00')],
        salary_components: [
          { id: BASIC, name: 'Basic', is_basic: true },
          { id: HRA, name: 'House rent', is_basic: false },
        ],
        payroll_pf_exclusions: [],
        payroll_run_overrides: [
          override('tds', '100.00'),
          override('pf_employee', '100.00'),
          override('esi_employee', '50.00'),
        ],
        payroll_recovery_lines: [
          {
            id: RECOVERY,
            membership_id: MEMBER,
            month_raised: '2026-10',
            outstanding_amount: '500.00',
            original_amount: '500.00',
          },
        ],
        payroll_off_cycle_lines: offCycle,
        payroll_payslips: (q) =>
          q.selectStr === 'id'
            ? [{ id: DESTROYED }]
            : [{ user_id: USER, tds: '0.00' }],
        report_requests: [{ r2_key: 'payroll/old.pdf' }],
      },
      maybeSingle: {
        tenants: {
          data: { company_name: 'Acme', address: '1 Road' },
          error: null,
        },
      },
      single: { payroll_runs: { data: { initiated_by: OWNER }, error: null } },
    });
    const { pg, queries: pgQueries } = makePg({
      offCycle,
      presentUsers: [USER],
    });
    const pgQ = (needle: string) =>
      pgQueries.find((q) => q.text.includes(needle));
    const { service, deleteObject } = buildEngine(admin, pg);
    await service.executeRun(RUN, TENANT, MONTH);
    const adminRead = (table: string, selectPrefix?: string) =>
      queries.find(
        (x) =>
          x.table === table &&
          x.action === 'select' &&
          (!selectPrefix || x.selectStr.startsWith(selectPrefix)),
      );
    const opsOf = (query: (typeof queries)[number] | undefined) =>
      query?.ops ?? [];
    expect(opsOf(adminRead('payroll_run_overrides'))).toContainEqual([
      'eq',
      'tenant_id',
      TENANT,
    ]);
    expect(opsOf(adminRead('payroll_run_overrides'))).toContainEqual([
      'eq',
      'month',
      MONTH,
    ]);
    const recoveryRead = adminRead('payroll_recovery_lines');
    expect(opsOf(recoveryRead)).toContainEqual(['eq', 'tenant_id', TENANT]);
    expect(opsOf(recoveryRead)).toContainEqual(['gt', 'outstanding_amount', 0]);
    const priorSlips = adminRead('payroll_payslips', 'user_id, tds');
    expect(opsOf(priorSlips)).toContainEqual(['eq', 'tenant_id', TENANT]);
    expect(opsOf(priorSlips)).toContainEqual([
      'gte',
      'salary_period',
      '2026-04',
    ]);
    expect(opsOf(priorSlips)).toContainEqual(['lt', 'salary_period', MONTH]);
    const destroyedSlips = adminRead('payroll_payslips', 'id');
    expect(opsOf(destroyedSlips)).toContainEqual(['eq', 'tenant_id', TENANT]);
    expect(opsOf(destroyedSlips)).toContainEqual([
      'eq',
      'salary_period',
      MONTH,
    ]);
    const pdfRead = adminRead('report_requests');
    expect(opsOf(pdfRead)).toContainEqual(['eq', 'tenant_id', TENANT]);
    expect(opsOf(pdfRead)).toContainEqual([
      'in',
      'params->>payslipId',
      [DESTROYED],
    ]);
    expect(opsOf(pdfRead)).toContainEqual(['not', 'r2_key', 'is', null]);
    const orphanRead = adminRead('memberships', 'id, users');
    expect(opsOf(orphanRead)).toContainEqual(['eq', 'tenant_id', TENANT]);
    expect(opsOf(orphanRead)).toContainEqual(['in', 'id', [ORPHAN]]);
    const claimWrite = queries.find(
      (x) => x.table === 'payroll_runs' && x.action === 'update',
    );
    expect(opsOf(claimWrite)).toContainEqual(['eq', 'id', RUN]);
    expect(opsOf(claimWrite)).toContainEqual(['eq', 'status', 'queued']);
    const slips = pgQueries.filter((q) =>
      q.text.includes('insert into public.payroll_payslips'),
    );
    expect(slips[0].values[0]).toBe(TENANT);
    expect(slips[0].values[5]).toBe('PS-2026-11-0001');
    expect(slips[0].values.slice(26, 41).join('|')).toBe(
      '26|0|26|26|21000.00|100.00|100.00|50.00|520.00|16000.00|false|100.00|1450.00|1700.00|19300.00',
    );
    expect(JSON.parse(slips[0].values[41] as string)).toEqual([
      { name: 'Basic', amount: '15000.00' },
      { name: 'House rent', amount: '5000.00' },
      { name: 'Arrear', amount: '1000.00' },
    ]);
    const deleteIndex = pgQueries.findIndex((q) =>
      q.text.includes('delete from public.payroll_payslips'),
    );
    const insertIndex = pgQueries.findIndex((q) =>
      q.text.includes('insert into public.payroll_payslips'),
    );
    expect(pgQueries[deleteIndex].values).toEqual([TENANT, MONTH]);
    expect(deleteIndex).toBeLessThan(insertIndex);
    expect(pgQ('delete from public.payroll_recovery_lines')?.values).toEqual([
      TENANT,
      MONTH,
    ]);
    expect(pgQ('update public.payroll_off_cycle_lines')?.values[0]).toBe(
      TENANT,
    );
    expect(pgQ('update public.payroll_off_cycle_lines')?.values[2]).toEqual([
      LINE_WAGE,
      LINE_REC,
    ]);
    expect(
      pgQueries
        .filter((q) => q.text.includes('update public.payroll_recovery_lines'))
        .map((q) => q.values),
    ).toEqual([[TENANT, '0.00', RECOVERY]]);
    const completed = pgQ("status = 'completed'");
    expect(JSON.parse(completed?.values[1] as string)).toMatchObject({
      employees: 1,
      payslips: 1,
      divisor: 'fixed-26',
      offCycle: {
        staged: 3,
        applied: 2,
        orphaned: [{ employee: 'Gone', label: 'Bonus', amount: '300.00' }],
      },
      recovery: {
        outstandingBefore: '500.00',
        outstandingAfter: '0.00',
        raisedThisRun: '0.00',
      },
    });
    expect(completed?.values[2]).toBe(OWNER);
    expect(deleteObject).toHaveBeenCalledWith('payroll/old.pdf');
    const audit = rpc.mock.calls.map((c) => c[1] as Row);
    expect(audit).toHaveLength(2);
    expect(audit[0]).toMatchObject({
      p_actor: OWNER,
      p_action: 'payroll.run_completed',
      p_details: { month: MONTH, payslips: 1, autoApproved: true },
    });
    expect(audit[1]).toMatchObject({
      p_action: 'payroll.offcycle_skipped',
      p_details: { id: LINE_ORPHAN, reason: 'not_active_employee' },
    });
  });
});
