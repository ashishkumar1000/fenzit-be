import { bootWorld, PayrollWorld } from './payroll-world';
import { addLine } from './payroll-world-ops';
import { putEsiConfig, putJson, setEsiNumber } from './esi-world';

/**
 * The ESI run world: one employee per scenario (HRA is 40% of Basic, so gross
 * is 1.4 x Basic). Month 1 is run on the government rules; the scenario notes
 * say what each one proves.
 */
export interface Scenario {
  key: string;
  basic: string;
  /** No ESI (IP) number on the record. */
  noIp?: boolean;
  /** Stopped from ESI by the owner. */
  excluded?: boolean;
  /** Month-1 override of the employee share. */
  override?: string;
  /** Joined on the 16th of month 1 (paid for half the month). */
  lateJoiner?: boolean;
}

export const SCENARIOS: Scenario[] = [
  { key: 'e150', basic: '20000.00' }, // 20,000 x 0.75% = 150.00 exactly
  { key: 'atCeiling', basic: '21000.00' }, // on the ceiling: covered
  { key: 'overCeiling', basic: '21001.00' }, // one rupee over: not covered
  { key: 'noIp', basic: '10000.00', noIp: true },
  { key: 'excluded', basic: '10000.00', excluded: true },
  { key: 'joiner', basic: '21000.00', lateJoiner: true }, // covered, paid on the earned part
  { key: 'joinerOver', basic: '22000.00', lateJoiner: true }, // earned below, contract above
  { key: 'lowPaid', basic: '4000.00' }, // under the daily-wage exemption
  { key: 'highPaid', basic: '6000.00' }, // over it
  { key: 'frac', basic: '20500.00' }, // 153.75 -> rounding shows
  { key: 'ovr', basic: '20000.00', override: '100.00' },
  { key: 'ovrNoIp', basic: '20000.00', noIp: true, override: '100.00' },
  { key: 'ovrOver', basic: '22000.00', override: '100.00' }, // gross 30,800
  { key: 'lowOvr', basic: '4000.00', override: '20.00' }, // exempt, then overridden
  { key: 'exclOvr', basic: '10000.00', excluded: true, override: '50.00' },
  { key: 'short', basic: '20000.00', override: '30000.00' }, // more than pay can cover
  { key: 'bonus', basic: '20000.00' },
  { key: 'arrear', basic: '20000.00' },
  { key: 'wageBig', basic: '20000.00' },
];

export async function bootEsiRunWorld(): Promise<PayrollWorld> {
  const w = await bootWorld(
    SCENARIOS.map((s) => ({ key: s.key, basic: s.basic })),
    { months: 2 },
  );
  for (const [i, s] of SCENARIOS.entries()) {
    if (!s.noIp)
      await setEsiNumber(w, s.key, `55${String(i).padStart(8, '0')}`);
  }
  await w.pool.query(
    `update public.memberships set join_date = $1
      where tenant_id = $2 and user_id = any($3::uuid[])`,
    [
      `${w.month}-16`,
      w.tenant,
      SCENARIOS.filter((s) => s.lateJoiner).map((s) => w.employees[s.key]),
    ],
  );
  for (const s of SCENARIOS.filter((x) => x.excluded)) {
    const r = await putJson(
      w,
      `/api/v1/payroll/employees/${w.employees[s.key]}/esi-exclusion`,
      { excluded: true },
    );
    if (r.statusCode !== 200)
      throw new Error(`exclude ${s.key}: ${r.statusCode}`);
  }
  const cfg = await putEsiConfig(w, `${w.month}-01`);
  if (cfg.statusCode !== 200) throw new Error(`esi-config: ${cfg.statusCode}`);
  for (const s of SCENARIOS.filter((x) => x.override)) {
    const r = await putJson(
      w,
      `/api/v1/payroll/employees/${w.employees[s.key]}/run-override`,
      {
        month: w.month,
        field: 'esi_employee',
        amount: s.override,
        acknowledgedLiability: true,
      },
    );
    if (r.statusCode !== 200)
      throw new Error(`override ${s.key}: ${r.statusCode}`);
  }
  const lines: Array<[string, string, number, 'wage' | 'bonus']> = [
    ['bonus', 'Festival bonus', 9000, 'bonus'],
    ['arrear', 'Arrear', 3000, 'wage'],
    ['wageBig', 'Big arrear', 9000, 'wage'],
  ];
  for (const [key, label, amount, tag] of lines) {
    const r = await addLine(w, { key, label, amount, tag });
    if (r.statusCode !== 201) throw new Error(`extra ${key}: ${r.statusCode}`);
  }
  return w;
}
