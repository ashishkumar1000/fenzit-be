import type { PayrollWorld } from './payroll-world';

/** The calls the extra-payment journeys repeat: run, read a payslip, add a line. */
export interface RunView {
  id: string;
  status: string;
  summary: Record<string, unknown> | null;
  errorMessage: string | null;
}

export async function startRun(
  w: PayrollWorld,
  month = w.month,
  headers = w.ownerHeaders(),
): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  const res = await w.app.inject({
    method: 'POST',
    url: '/api/v1/payroll/runs',
    headers,
    payload: { month },
  });
  return { statusCode: res.statusCode, body: JSON.parse(res.body) };
}

/** Start a run and poll it to completion; the caller asserts the status. */
export async function runMonth(
  w: PayrollWorld,
  month = w.month,
): Promise<RunView> {
  const started = await startRun(w, month);
  if (started.statusCode !== 202) {
    throw new Error(`run refused: ${JSON.stringify(started.body)}`);
  }
  return awaitRun(w, started.body['id'] as string);
}

export async function awaitRun(
  w: PayrollWorld,
  runId: string,
): Promise<RunView> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const res = await w.app.inject({
      method: 'GET',
      url: `/api/v1/payroll/runs/${runId}`,
      headers: w.ownerHeaders(),
    });
    const body = JSON.parse(res.body) as RunView;
    if (body.status === 'completed' || body.status === 'failed') return body;
    if (Date.now() > deadline) throw new Error(`run ${runId} did not finish`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

export interface Payslip {
  gross_earnings: string;
  pf_employee: string;
  tds: string;
  other_deductions: string;
  total_deductions: string;
  net_wages: string;
  earning_lines: Array<{ name: string; amount: string }>;
  deduction_lines: Array<{ source: string; amount: string }>;
  extras_note: {
    recoveredThisMonth: string | null;
    carriedToNextRun: string | null;
  } | null;
}

/** The employee's payslip row for a month, straight from the database. */
export async function payslipOf(
  w: PayrollWorld,
  key: string,
  month = w.month,
): Promise<Payslip> {
  const { rows } = await w.pool.query<Payslip>(
    `select p.gross_earnings::text, p.pf_employee::text, p.tds::text,
            p.other_deductions::text, p.total_deductions::text, p.net_wages::text,
            p.earning_lines, p.deduction_lines, p.extras_note
       from public.payroll_payslips p
       join public.memberships m on m.id = p.membership_id
      where p.tenant_id = $1 and p.salary_period = $2 and m.user_id = $3`,
    [w.tenant, month, w.employees[key]],
  );
  if (!rows[0]) throw new Error(`no payslip for ${key} in ${month}`);
  return rows[0];
}

export async function membershipOf(
  w: PayrollWorld,
  key: string,
): Promise<string> {
  const { rows } = await w.pool.query<{ id: string }>(
    `select id from public.memberships where tenant_id = $1 and user_id = $2`,
    [w.tenant, w.employees[key]],
  );
  if (!rows[0]) throw new Error(`no membership for ${key}`);
  return rows[0].id;
}

export interface LineInput {
  key: string;
  label: string;
  amount: number;
  tag?: 'wage' | 'bonus';
  month?: string;
  repeatMonths?: number;
}

/** POST an extra payment as the owner; returns the raw response parts. */
export async function addLine(
  w: PayrollWorld,
  line: LineInput,
  headers = w.ownerHeaders(),
): Promise<{ statusCode: number; body: any }> {
  const res = await w.app.inject({
    method: 'POST',
    url: '/api/v1/payroll/off-cycle-lines',
    headers,
    payload: {
      membershipId: await membershipOf(w, line.key),
      month: line.month ?? w.month,
      label: line.label,
      amount: line.amount,
      tag: line.tag,
      acknowledged: line.amount < 0 ? true : undefined,
      repeatMonths: line.repeatMonths,
    },
  });
  return { statusCode: res.statusCode, body: JSON.parse(res.body || '{}') };
}

/** payroll_payslips column names differ from the API's: the audit of totals. */
export function paisa(text: string): number {
  return Math.round(Number(text) * 100);
}

/** AC2 (NFR-1): the payslip adds up to the paisa and net is never negative. */
export function expectMoneyAddsUp(p: Payslip): void {
  const sum = (xs: Array<{ amount: string }>) =>
    xs.reduce((t, x) => t + paisa(x.amount), 0);
  expect(sum(p.earning_lines)).toBe(paisa(p.gross_earnings));
  expect(sum(p.deduction_lines)).toBe(paisa(p.total_deductions));
  expect(paisa(p.gross_earnings) - paisa(p.total_deductions)).toBe(
    paisa(p.net_wages),
  );
  expect(paisa(p.net_wages)).toBeGreaterThanOrEqual(0);
}

/** The owner approves a completed run, then locks its month (28-19, 28-4). */
export async function approveAndLock(
  w: PayrollWorld,
  runId: string,
  month = w.month,
): Promise<void> {
  const approve = await w.app.inject({
    method: 'POST',
    url: `/api/v1/payroll/runs/${runId}/approve`,
    headers: w.ownerHeaders(),
  });
  if (approve.statusCode >= 300) throw new Error(`approve: ${approve.body}`);
  const lock = await w.app.inject({
    method: 'POST',
    url: `/api/v1/payroll/months/${month}/lock`,
    headers: w.ownerHeaders(),
  });
  if (lock.statusCode !== 200) throw new Error(`lock: ${lock.body}`);
}

/** The month's extra-payment lines straight from the database. */
export async function linesOf(
  w: PayrollWorld,
  key: string,
  month = w.month,
): Promise<Array<{ label: string; amount: string; status: string }>> {
  const { rows } = await w.pool.query(
    `select l.label, l.amount::text, l.status
       from public.payroll_off_cycle_lines l
       join public.memberships m on m.id = l.membership_id
      where l.tenant_id = $1 and m.user_id = $2 and l.month = $3
      order by l.created_at, l.label`,
    [w.tenant, w.employees[key], month],
  );
  return rows;
}

/** payroll_recovery_lines rows (the carried shortfall) for one employee. */
export async function carriedOf(
  w: PayrollWorld,
  key: string,
): Promise<
  Array<{ month_raised: string; original: string; outstanding: string }>
> {
  const { rows } = await w.pool.query(
    `select r.month_raised, r.original_amount::text as original,
            r.outstanding_amount::text as outstanding
       from public.payroll_recovery_lines r
       join public.memberships m on m.id = r.membership_id
      where r.tenant_id = $1 and m.user_id = $2 order by r.created_at`,
    [w.tenant, w.employees[key]],
  );
  return rows;
}
