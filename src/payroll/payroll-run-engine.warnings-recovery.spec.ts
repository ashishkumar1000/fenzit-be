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
/** Warning wiring and recovery-floor boundaries. */
const BASIC = 'basic-1';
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
const person = (id: string, user = `u-${id}`, patch: Row = {}): Row => ({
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
const structure = (membership_id: string): Row => ({
  membership_id,
  effective_from: '2026-04-01',
  lines: [{ componentId: BASIC, amount: '15000.00' }],
});
const recoveryRow = (
  id: string,
  month_raised: string,
  outstanding: string,
  original = outstanding,
): Row => ({
  id,
  membership_id: 'm-1',
  month_raised,
  outstanding_amount: outstanding,
  original_amount: original,
});
function run(rows: AdminCfg['rows'], pgCfg: PgCfg, divisor = 'fixed-26') {
  const { admin, rpc } = makeAdmin({
    rows: { ...EMPTY_ROWS, ...rows },
    single: { payroll_runs: { data: { initiated_by: OWNER }, error: null } },
    maybeSingle: {
      tenants: { data: { company_name: 'Acme', address: null }, error: null },
    },
  });
  const { pg, queries: pgQueries } = makePg(pgCfg);
  const { service } = buildEngine(admin, pg, { divisor });
  return { service, pgQueries, rpc };
}
const summaryOf = (pgQueries: Array<{ text: string; values: unknown[] }>) => {
  const completed = pgQueries.find((q) =>
    q.text.includes("status = 'completed'"),
  );
  return JSON.parse(completed?.values[1] as string) as {
    warnings: string[];
    recovery: { outstandingBefore: string; outstandingAfter: string };
  };
};
const slipsOf = (pgQueries: Array<{ text: string; values: unknown[] }>) =>
  pgQueries.filter((q) =>
    q.text.includes('insert into public.payroll_payslips'),
  );
describe('PayrollRunEngineService.executeRun — warnings', () => {
  it('flags LOP over payable days in the payslip warnings and floors pay at zero', async () => {
    const unpaidLeaves = Array.from({ length: 27 }, (_, i) => ({
      employee_id: 'u-m1',
      leave_date: `2026-11-${String(i + 1).padStart(2, '0')}`,
      part: 'full_day',
    }));
    const t = run(
      {
        memberships: [person('m-1', 'u-m1')],
        salary_structures: [structure('m-1')],
        salary_components: [{ id: BASIC, name: 'Basic', is_basic: true }],
      },
      { presentUsers: ['u-m1'], unpaidLeaves },
    );
    await t.service.executeRun(RUN, TENANT, MONTH);
    const slip = slipsOf(t.pgQueries)[0];
    expect(JSON.parse(slip.values[44] as string)).toEqual([
      'the LOP days exceed the payable days — the net is floored at zero and the shortfall needs an off-cycle correction',
    ]);
    expect(slip.values[26]).toBe(26);
    expect(slip.values[27]).toBe(27);
    expect(slip.values[28]).toBe(0);
    expect(summaryOf(t.pgQueries).warnings).toEqual([]);
  });
  it('flags no-attendance and checkout-missing dates in payslip and summary warnings', async () => {
    const overrides = Array.from({ length: 21 }, (_, i) => i + 10)
      .filter((day) => day !== 12)
      .map((day) => ({
        employee_id: 'u-m-2',
        work_date: `2026-11-${String(day).padStart(2, '0')}`,
        status: 'present',
        manual_checkin_at: null,
        manual_checkout_at: null,
      }));
    const t = run(
      {
        memberships: [person('m-2')],
        salary_structures: [structure('m-2')],
        salary_components: [{ id: BASIC, name: 'Basic', is_basic: true }],
      },
      {
        dayOverrides: overrides,
        enrolments: [
          {
            employee_id: 'u-m-2',
            valid: '[2026-11-10,)',
            enabled_at: new Date('2026-11-10'),
          },
        ],
        records: [
          {
            employee_id: 'u-m-2',
            work_date: '2026-11-12',
            checkin_at: new Date('2026-11-12T04:00:00Z'),
            checkout_at: null,
            checkin_distance_m: null,
            checkout_distance_m: null,
          },
        ],
      },
    );
    await t.service.executeRun(RUN, TENANT, MONTH);
    const dates = Array.from(
      { length: 9 },
      (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`,
    );
    expect(JSON.parse(slipsOf(t.pgQueries)[0].values[44] as string)).toEqual([
      ...dates.map(
        (d) => `no attendance data on ${d} — paid pending correction`,
      ),
      'checkout_missing on 2026-11-12 — paid pending owner correction',
    ]);
    expect(summaryOf(t.pgQueries).warnings).toEqual([
      `Name m-2: paid days without attendance data (${dates.join(', ')})`,
      'Name m-2: checkout missing (2026-11-12) — paid pending correction',
    ]);
  });
  it('emits PAN/ESI/UAN/PF-account warnings with the exact missing-identity copy', async () => {
    const t = run(
      {
        payroll_pf_config: [{ effective_from: '2026-04-01', covered: true }],
        payroll_esi_config: [esiConfig],
        memberships: [
          person('m-none', 'u-none', {
            pan: null,
            esi_number: null,
            uan_number: null,
            pf_account_number: null,
          }),
          person('m-uan', 'u-uan', { uan_number: '  ' }),
          person('m-pf', 'u-pf', { pf_account_number: '  ' }),
          person('m-ok', 'u-ok'),
        ],
        salary_structures: [
          structure('m-none'),
          structure('m-uan'),
          structure('m-pf'),
          structure('m-ok'),
        ],
        salary_components: [{ id: BASIC, name: 'Basic', is_basic: true }],
      },
      { presentUsers: ['u-none', 'u-uan', 'u-pf', 'u-ok'] },
    );
    await t.service.executeRun(RUN, TENANT, MONTH);
    expect(summaryOf(t.pgQueries).warnings).toEqual([
      'Name m-none: no PAN on the employment record',
      'Name m-none: no ESI number on the employment record — ESI is not deducted',
      'Name m-none: no PF account number or UAN on the employment record — PF is not deducted',
      'Name m-uan: no UAN on the employment record — PF is not deducted',
      'Name m-pf: no PF account number on the employment record — PF is not deducted',
    ]);
  });
  it.each([
    [
      '2026-11',
      '2026-11-30',
      'Name m-1: ₹5000.00 of TDS could not be deducted on this final run',
    ],
    [
      '2027-03',
      null,
      'Name m-1: ₹5000.00 of TDS could not be deducted and the financial year ends',
    ],
  ])(
    'warns for ESI and TDS shortfalls in %s with the exact wording',
    async (month, exit_date, tdsWarning) => {
      const t = run(
        {
          payroll_pf_config: [{ effective_from: '2026-04-01', covered: true }],
          payroll_esi_config: [esiConfig],
          memberships: [person('m-1', 'u-m1', { exit_date })],
          salary_structures: [structure('m-1')],
          salary_components: [{ id: BASIC, name: 'Basic', is_basic: true }],
          payroll_run_overrides: [
            {
              membership_id: 'm-1',
              field: 'pf_employee',
              amount: '100000.00',
            },
            { membership_id: 'm-1', field: 'tds', amount: '5000.00' },
          ],
        },
        { month, presentUsers: ['u-m1'] },
      );
      await t.service.executeRun(RUN, TENANT, month);
      expect(summaryOf(t.pgQueries).warnings).toEqual([
        'Name m-1: ₹113.00 of ESI could not be deducted this month',
        tdsWarning,
      ]);
      expect(JSON.parse(slipsOf(t.pgQueries)[0].values[44] as string)).toEqual(
        [],
      );
    },
  );
});
describe('PayrollRunEngineService.executeRun — recovery floor', () => {
  it('absorbs older-month recoveries first when the net floor only partly covers the ledger', async () => {
    const t = run(
      {
        memberships: [person('m-1', 'u-m1')],
        salary_structures: [structure('m-1')],
        salary_components: [{ id: BASIC, name: 'Basic', is_basic: true }],
        payroll_recovery_lines: [
          recoveryRow('rec-new', '2026-10', '10000.00'),
          recoveryRow('rec-old', '2026-09', '10000.00'),
        ],
      },
      { presentUsers: ['u-m1'] },
    );
    await t.service.executeRun(RUN, TENANT, MONTH);
    const slip = slipsOf(t.pgQueries)[0];
    expect(slip.values[38]).toBe('15000.00');
    expect(slip.values[40]).toBe('0.00');
    const deductions = JSON.parse(slip.values[42] as string) as Array<{
      source: string;
      amount: string;
    }>;
    expect(deductions.filter((d) => d.source.startsWith('recovery:'))).toEqual([
      { source: 'recovery:2026-09', amount: '10000.00' },
      { source: 'recovery:2026-10', amount: '5000.00' },
    ]);
    const updates = t.pgQueries
      .filter((q) => q.text.includes('update public.payroll_recovery_lines'))
      .map((q) => q.values);
    expect(updates).toContainEqual([TENANT, '0.00', 'rec-old']);
    expect(updates).toContainEqual([TENANT, '5000.00', 'rec-new']);
    expect(summaryOf(t.pgQueries).recovery).toEqual({
      outstandingBefore: '20000.00',
      outstandingAfter: '5000.00',
      raisedThisRun: '0.00',
    });
  });
  it('subtracts the already-absorbed part of a surviving own-month recovery from outstandingAfter', async () => {
    const t = run(
      {
        memberships: [person('m-1', 'u-m1')],
        salary_structures: [structure('m-1')],
        salary_components: [{ id: BASIC, name: 'Basic', is_basic: true }],
        payroll_recovery_lines: [
          recoveryRow('own-partial', '2026-11', '200.00', '500.00'),
        ],
      },
      { presentUsers: ['u-m1'] },
    );
    await t.service.executeRun(RUN, TENANT, MONTH);
    expect(
      t.pgQueries.some((q) =>
        q.text.includes('update public.payroll_recovery_lines'),
      ),
    ).toBe(false);
    expect(summaryOf(t.pgQueries).recovery).toEqual({
      outstandingBefore: '200.00',
      outstandingAfter: '0.00',
      raisedThisRun: '0.00',
    });
  });
});
