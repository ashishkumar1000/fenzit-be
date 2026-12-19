import {
  buildEngine,
  EMPTY_ROWS,
  makeAdmin,
  makePg,
  OWNER,
  RUN,
  TENANT,
  type AdminCfg,
  type PgCfg,
  type Row,
} from './payroll-run-engine-test-builder';
/**
 * Run-engine divisor selection on the 31-day 2026-10 month: calendar (31),
 * fixed-30 (30) and fixed-26 (26) each drive the summary, payslip
 * divisor_convention and capped payable/paid days.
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
function build(rows: AdminCfg['rows'], pgCfg: PgCfg, divisor: string) {
  const { admin } = makeAdmin({
    rows,
    single: claimed,
    maybeSingle: tenant,
  });
  const { pg, queries: pgQueries } = makePg(pgCfg);
  return { service: buildEngine(admin, pg, { divisor }).service, pgQueries };
}
describe('PayrollRunEngineService.executeRun — divisor variants', () => {
  it.each([
    ['calendar', 31],
    ['fixed-30', 30],
    ['fixed-26', 26],
  ])(
    'selects the %s divisor on the 31-day 2026-10 month and caps payable days',
    async (divisor, payable) => {
      const memberRows = {
        ...EMPTY_ROWS,
        memberships: [person('m-div', 'u-div')],
        salary_structures: [
          structure('m-div', [{ componentId: BASIC, amount: '15000.00' }]),
        ],
        salary_components: [{ id: BASIC, name: 'Basic', is_basic: true }],
      };
      const t = build(
        memberRows,
        { month: '2026-10', presentUsers: ['u-div'] },
        divisor,
      );
      await t.service.executeRun(RUN, TENANT, '2026-10');
      const slip = t.pgQueries.find((q) =>
        q.text.includes('insert into public.payroll_payslips'),
      );
      expect(slip?.values[23]).toBe(divisor);
      expect(slip?.values[26]).toBe(payable);
      expect(slip?.values[28]).toBe(payable);
      const completed = t.pgQueries.find((q) =>
        q.text.includes("status = 'completed'"),
      );
      expect(JSON.parse(completed?.values[1] as string).divisor).toBe(divisor);
    },
  );
});
