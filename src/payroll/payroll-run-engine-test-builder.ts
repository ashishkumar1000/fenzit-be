import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { StorageService } from '../storage/storage.service';
import { PayrollSettingsService } from './payroll-settings.service';
import { PayrollRunEngineService } from './payroll-run-engine.service';

/**
 * Shared stand-in for the payroll-run engine unit specs: a fake Supabase
 * admin that records every filter/op per query, a fake pg pool whose
 * transaction routes SQL shapes and throws on anything unexpected, and the
 * engine builder with stub settings/storage. Not a `.spec.ts` file, so Jest
 * never runs it and coverage excludes the `-test-builder.ts` suffix.
 */
export const TENANT = 't1';
export const OWNER = 'owner-1';
export const RUN = 'run-1';
export const MONTH = '2026-11';

export type Row = Record<string, unknown>;
export interface Query {
  table: string;
  action: string;
  payload: unknown;
  selectStr: string;
  ops: unknown[][];
}
type AdminError = { message: string; code?: string };
export interface AdminCfg {
  rows?: Record<string, Row[] | ((q: Query) => Row[])>;
  single?: Record<string, { data: unknown; error: unknown }>;
  maybeSingle?: Record<string, { data: unknown; error: unknown }>;
  errors?: Record<string, AdminError | ((q: Query) => AdminError | null)>;
}
export const EMPTY_ROWS: Record<string, Row[]> = Object.fromEntries(
  'payroll_deduction_heads payroll_pf_config payroll_esi_config payroll_esi_exclusions memberships salary_structures salary_components payroll_pf_exclusions payroll_run_overrides payroll_recovery_lines payroll_off_cycle_lines payroll_payslips tenants report_requests'
    .split(' ')
    .map((t) => [t, []]),
);

export function makeAdmin(cfg: AdminCfg = {}) {
  const queries: Query[] = [];
  const rowsFor = (q: Query): Row[] => {
    const spec = (cfg.rows ?? EMPTY_ROWS)[q.table];
    if (spec === undefined) throw new Error(`unexpected table ${q.table}`);
    return typeof spec === 'function' ? spec(q) : spec;
  };
  const outcome = (q: Query, terminal?: string) => {
    const raw = cfg.errors?.[q.table];
    const error = typeof raw === 'function' ? raw(q) : raw;
    if (error) return { data: null, error };
    if (terminal === 'single' && cfg.single?.[q.table])
      return cfg.single[q.table];
    if (terminal === 'maybeSingle' && cfg.maybeSingle?.[q.table])
      return cfg.maybeSingle[q.table];
    if (terminal) return { data: rowsFor(q)[0] ?? null, error: null };
    return q.action === 'select'
      ? { data: rowsFor(q), error: null }
      : { data: null, error: null };
  };
  const from = jest.fn((table: string) => {
    const q: Query = {
      table,
      action: 'select',
      payload: null,
      selectStr: '',
      ops: [],
    };
    queries.push(q);
    const b: Record<string, jest.Mock> = {};
    for (const m of ['eq', 'in', 'not', 'gt', 'gte', 'lt', 'order', 'limit'])
      b[m] = jest.fn((...args: unknown[]) => {
        q.ops.push([m, ...args]);
        return b;
      });
    b['select'] = jest.fn((s = '') => {
      q.selectStr = s;
      q.ops.push(['select', s]);
      return b;
    });
    b['update'] = jest.fn((payload: unknown) => {
      q.action = 'update';
      q.payload = payload;
      return b;
    });
    b['then'] = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
      Promise.resolve(outcome(q)).then(res, rej);
    b['maybeSingle'] = jest.fn(() =>
      Promise.resolve(outcome(q, 'maybeSingle')),
    );
    b['single'] = jest.fn(() => Promise.resolve(outcome(q, 'single')));
    return b;
  });
  const rpc = jest.fn(() => Promise.resolve({ data: null, error: null }));
  return { admin: { from, rpc }, queries, rpc };
}

export interface PgCfg {
  month?: string;
  presentUsers?: string[];
  dayOverrides?: Row[];
  enrolments?: Row[];
  unpaidLeaves?: Row[];
  records?: Row[];
  offCycle?: Row[];
  fingerprint?: Row[];
  status?: string;
  locks?: Row[];
  owner?: Row | null;
  failPriorRead?: boolean;
}

export function makePg(cfg: PgCfg = {}) {
  const queries: Array<{ text: string; values: unknown[] }> = [];
  let seq = 0;
  const month = cfg.month ?? MONTH;
  const [y, m] = month.split('-').map(Number);
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const dates = Array.from(
    { length: days },
    (_, i) => `${month}-${String(i + 1).padStart(2, '0')}`,
  );
  const today = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
  const enrolled =
    cfg.enrolments ??
    (cfg.presentUsers ?? []).map((employee_id) => ({
      employee_id,
      valid: '[2026-01-01,)',
      enabled_at: new Date('2026-01-01'),
    }));
  const unpaidDates = new Set(
    (cfg.unpaidLeaves ?? []).map(
      (l) => `${String(l['employee_id'])}|${String(l['leave_date'])}`,
    ),
  );
  const overrides =
    cfg.dayOverrides ??
    (cfg.presentUsers ?? []).flatMap((employee_id) =>
      dates
        .filter((date) => !unpaidDates.has(`${employee_id}|${date}`))
        .map((work_date) => ({
          employee_id,
          work_date,
          status: 'present',
          manual_checkin_at: null,
          manual_checkout_at: null,
        })),
    );
  const offCycle = cfg.offCycle ?? cfg.fingerprint ?? [];
  const owner =
    cfg.owner === undefined
      ? { user_id: OWNER, name: 'Owner', disabled: false }
      : cfg.owner;
  const route = (text: string, values: unknown[]): Row[] => {
    if (text.includes('pg_advisory_xact_lock')) return [];
    if (text.includes('attendance_today')) return [{ today }];
    if (text.includes('from public.tenants'))
      return [{ timezone: 'Asia/Kolkata' }];
    if (text.includes('attendance_settings'))
      return [{ enabled: true, setup_completed_at: new Date() }];
    if (text.includes('attendance_enrolments')) {
      const ids = Array.isArray(values[1]) ? (values[1] as string[]) : [];
      return enrolled.filter((r) => ids.includes(String(r['employee_id'])));
    }
    if (text.includes('attendance_day_overrides')) return overrides;
    if (text.includes('attendance_weekly_off_defaults'))
      return [{ valid: '[2026-01-01,)', days: [] }];
    if (text.includes('attendance_records')) return cfg.records ?? [];
    if (text.includes('t.paid = false')) return cfg.unpaidLeaves ?? [];
    if (text.includes('group by membership_id')) {
      if (cfg.failPriorRead) throw new Error('prior read failed');
      return [];
    }
    if (text.includes('from public.payroll_off_cycle_lines')) return offCycle;
    if (text.includes('select status from public.payroll_runs'))
      return [{ status: cfg.status ?? 'running' }];
    if (text.includes('from public.payroll_month_locks'))
      return cfg.locks ?? [];
    if (text.includes('insert into public.payroll_slip_sequences'))
      return [{ last_seq: ++seq }];
    if (text.includes('join public.users u')) return owner ? [owner] : [];
    const empty =
      "attendance_office_assignments|attendance_weekly_off_overrides|attendance_office_rules|outcome = 'mocked'|attendance_corrections|public.holidays|from public.leave_types|leave_request_days|delete from public.payroll_payslips|insert into public.payroll_payslips|update public.payroll_off_cycle_lines|update public.payroll_recovery_lines|delete from public.payroll_recovery_lines|insert into public.payroll_recovery_lines|status = 'completed'".split(
        '|',
      );
    if (empty.some((s) => text.includes(s))) return [];
    throw new Error(`pg stub: unhandled statement ${text.slice(0, 60)}`);
  };
  const tx = {
    query: jest.fn(async (text: string, values: unknown[] = []) => {
      queries.push({ text, values });
      const rows = route(text, values);
      return { rows, rowCount: rows.length };
    }),
  };
  return {
    pg: {
      withTransaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
    } as unknown as PgPoolFactory,
    queries,
  };
}

export function buildEngine(
  admin: { from: jest.Mock; rpc: jest.Mock },
  pg: PgPoolFactory,
  opts: { divisor?: string; deleteObject?: jest.Mock } = {},
) {
  const deleteObject = opts.deleteObject ?? jest.fn(() => Promise.resolve());
  const service = new PayrollRunEngineService(
    { createAdmin: () => admin } as unknown as SupabaseClientFactory,
    pg,
    { deleteObject } as unknown as StorageService,
    {
      read: async () => ({ divisorConvention: opts.divisor ?? 'fixed-26' }),
    } as unknown as PayrollSettingsService,
  );
  return { service, deleteObject };
}
