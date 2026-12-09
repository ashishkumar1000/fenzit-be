import type { PayrollWorld } from './payroll-world';
import { must } from './payroll-world';

/** A non-JSON body (a gateway error) stays visible instead of a SyntaxError. */
export function parseBody(text: string): any {
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

/** The government defaults as the PUT body (basic wage base, round up). */
export const GOV = {
  covered: true,
  employeeRate: '0.7500',
  employerRate: '3.2500',
  wageCeiling: '21000.00',
  dailyWageExemption: '176.00',
  wageBase: 'basic',
  rounding: 'up',
} as const;

export async function putEsiConfig(
  w: PayrollWorld,
  effectiveFrom: string,
  over: Record<string, unknown> = {},
  headers: Record<string, string> = w.ownerHeaders(),
): Promise<{ statusCode: number; body: any }> {
  const res = await w.app.inject({
    method: 'PUT',
    url: '/api/v1/payroll/esi-config',
    headers,
    payload: { effectiveFrom, ...GOV, ...over },
  });
  return { statusCode: res.statusCode, body: parseBody(res.body) };
}

export async function getJson(
  w: PayrollWorld,
  url: string,
  headers: Record<string, string> = w.ownerHeaders(),
): Promise<{ statusCode: number; body: any }> {
  const res = await w.app.inject({ method: 'GET', url, headers });
  return { statusCode: res.statusCode, body: parseBody(res.body) };
}

export async function putJson(
  w: PayrollWorld,
  url: string,
  payload: unknown,
  headers: Record<string, string> = w.ownerHeaders(),
): Promise<{ statusCode: number; body: any }> {
  const res = await w.app.inject({
    method: 'PUT',
    url,
    headers,
    payload: payload as never,
  });
  return { statusCode: res.statusCode, body: parseBody(res.body) };
}

/** Give (or clear) an employee's ESI (IP) number straight in the database. */
export async function setEsiNumber(
  w: PayrollWorld,
  key: string,
  value: string | null,
): Promise<void> {
  const rows = must(
    await w.admin
      .from('memberships')
      .update({ esi_number: value })
      .eq('tenant_id', w.tenant)
      .eq('user_id', w.employees[key])
      .select('id'),
  );
  if (rows.length !== 1) throw new Error(`no membership for ${key}`);
}

export interface EsiSlip {
  esi_employee: string;
  esi_employer: string;
  esi_wages: string;
  esi_exempt: boolean;
  paid_days: string;
  net_wages: string;
  total_deductions: string;
  deduction_lines: Array<{ source: string; amount: string }>;
  warnings: string[];
}

export async function esiSlip(
  w: PayrollWorld,
  key: string,
  month = w.month,
): Promise<EsiSlip> {
  const { rows } = await w.pool.query<EsiSlip>(
    `select p.esi_employee::text, p.esi_employer::text, p.esi_wages::text,
            p.esi_exempt, p.paid_days::text, p.net_wages::text,
            p.total_deductions::text, p.deduction_lines, p.warnings
       from public.payroll_payslips p
       join public.memberships m on m.id = p.membership_id
      where p.tenant_id = $1 and p.salary_period = $2 and m.user_id = $3`,
    [w.tenant, month, w.employees[key]],
  );
  if (rows.length !== 1) {
    throw new Error(`${rows.length} payslips for ${key} in ${month}`);
  }
  return rows[0];
}

export async function auditCount(
  w: PayrollWorld,
  action: string,
): Promise<number> {
  const { rows } = await w.pool.query<{ n: string }>(
    `select count(*)::text as n from public.audit_log
      where tenant_id = $1 and action = $2`,
    [w.tenant, action],
  );
  return Number(rows[0].n);
}

/** Rupees as text to integer paise by string parts (no float drift). */
export function paise(text: string): number {
  const m = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!m) throw new Error(`not money: ${String(text)}`);
  const n = Number(m[2]) * 100 + Number((m[3] ?? '').padEnd(2, '0') || 0);
  return m[1] ? -n : n;
}
