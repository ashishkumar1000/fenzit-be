import { IS_REAL_DB, PayrollWorld } from './helpers/payroll-world';
import {
  addLine,
  approveAndLock,
  expectMoneyAddsUp,
  membershipOf,
  payslipOf,
  runMonth,
  startRun,
} from './helpers/payroll-world-ops';
import {
  esiSlip,
  getJson,
  paise,
  putEsiConfig,
  putJson,
} from './helpers/esi-world';
import { bootEsiRunWorld, SCENARIOS } from './helpers/esi-run-world';

/**
 * ESI-5 (run half): what the monthly run does with ESI on a real database.
 * One employee per scenario (see helpers/esi-run-world.ts). Month 1 runs on
 * the government rules (Basic base); month 2 switches to Gross, a higher
 * ceiling, no exemption and exact paise through a dated revision.
 *
 * One sequential journey: the tests share the world and run in file order
 * (first run, re-run, lock, month 2), so run the whole file, not one test.
 */
jest.setTimeout(300_000);
const maybeIt = IS_REAL_DB ? it : it.skip;

/** Employee share, rounded up to the next rupee, in exact integer maths. */
const up = (wages: string): string =>
  Math.floor((paise(wages) * 75 + 999_999) / 1_000_000).toFixed(2);

describe('ESI on the monthly run (real DB)', () => {
  let w: PayrollWorld;
  let latestRun = '';
  const nameOf = async (key: string) =>
    (
      await w.pool.query<{ name: string }>(
        `select name from public.users where id = $1`,
        [w.employees[key]],
      )
    ).rows[0].name;
  const runWarnings = async () =>
    JSON.stringify(
      (await getJson(w, `/api/v1/payroll/runs/${latestRun}`)).body,
    );

  beforeAll(async () => {
    if (!IS_REAL_DB) return;
    w = await bootEsiRunWorld();
  });
  afterAll(async () => {
    if (w) await w.close();
  });

  maybeIt('the month runs once with the government rules', async () => {
    const run = await runMonth(w);
    expect(run.status).toBe('completed');
    latestRun = run.id;
  });

  maybeIt(
    'Rs 20,000 x 0.75% is exactly Rs 150.00, employer Rs 650.00',
    async () => {
      const s = await esiSlip(w, 'e150');
      expect(s.esi_employee).toBe('150.00');
      expect(s.esi_employer).toBe('650.00');
      expect(s.esi_wages).toBe('20000.00');
      expect(s.esi_exempt).toBe(false);
      expect(s.deduction_lines).toContainEqual({
        source: 'esi_employee',
        amount: '150.00',
      });
      expectMoneyAddsUp(await payslipOf(w, 'e150'));
    },
  );

  maybeIt(
    'rounding up: a share with paise goes to the next rupee',
    async () => {
      const at = await esiSlip(w, 'atCeiling'); // 157.50 -> 158, employer 682.50 -> 683
      expect(at.esi_employee).toBe('158.00');
      expect(at.esi_employer).toBe('683.00');
      const frac = await esiSlip(w, 'frac'); // 153.75 -> 154
      expect(frac.esi_employee).toBe('154.00');
      expect(frac.esi_employee).toBe(up(frac.esi_wages));
    },
  );

  maybeIt(
    'the ceiling is judged on the full-month wage: 21,000 in, 21,001 out',
    async () => {
      const out = await esiSlip(w, 'overCeiling');
      expect(out.esi_employee).toBe('0.00');
      expect(out.esi_employer).toBe('0.00');
      expect(
        out.deduction_lines.some(
          (l) => l.source === 'esi_employee' && l.amount !== '0.00',
        ),
      ).toBe(false);
    },
  );

  maybeIt(
    'unpaid days never change coverage, in either direction',
    async () => {
      const j = await esiSlip(w, 'joiner'); // contract 21,000: covered on what was earned
      expect(Number(j.paid_days)).toBeLessThan(20); // joined on the 16th
      expect(Number(j.esi_wages)).toBeGreaterThan(0);
      expect(Number(j.esi_wages)).toBeLessThan(21000);
      expect(j.esi_employee).toBe(up(j.esi_wages));
      const o = await esiSlip(w, 'joinerOver'); // earned below the ceiling, contract above it
      expect(Number(o.paid_days)).toBeLessThan(20);
      expect(o.esi_employee).toBe('0.00');
      expect(o.esi_employer).toBe('0.00');
    },
  );

  maybeIt(
    'extras never change coverage: a bonus is not wages, an arrear is paid on',
    async () => {
      const b = await esiSlip(w, 'bonus');
      expect(b.esi_wages).toBe('20000.00'); // the 9,000 bonus is not in the wage
      expect(b.esi_employee).toBe('150.00');
      const a = await esiSlip(w, 'arrear'); // 20,000 + 3,000 wage-tagged
      expect(a.esi_wages).toBe('23000.00');
      expect(a.esi_employee).toBe('173.00'); // 172.50 rounded up
      // 29,000 of wages is above the ceiling, yet the full-month wage (20,000) decides coverage
      const big = await esiSlip(w, 'wageBig');
      expect(big.esi_wages).toBe('29000.00');
      expect(big.esi_employee).toBe('218.00'); // 217.50 rounded up
    },
  );

  maybeIt(
    'daily-wage exemption: no employee share, employer still pays',
    async () => {
      const low = await esiSlip(w, 'lowPaid');
      expect(low.esi_exempt).toBe(true);
      expect(low.esi_employee).toBe('0.00');
      expect(low.esi_employer).toBe('130.00'); // 4,000 x 3.25%
      const high = await esiSlip(w, 'highPaid');
      expect(high.esi_exempt).toBe(false);
      expect(high.esi_employee).toBe('45.00'); // 6,000 x 0.75%
    },
  );

  maybeIt(
    'no IP number or excluded: nothing deducted; only the missing number is warned, by name',
    async () => {
      for (const k of ['noIp', 'excluded']) {
        const s = await esiSlip(w, k);
        expect(s.esi_employee).toBe('0.00');
        expect(s.esi_employer).toBe('0.00');
      }
      const warnings = await runWarnings();
      expect(warnings).toContain(
        `${await nameOf('noIp')}: no ESI number on the employment record — ESI is not deducted`,
      );
      expect(warnings).not.toContain(
        `${await nameOf('excluded')}: no ESI number`,
      );
      expect(warnings).not.toContain(`${await nameOf('e150')}: no ESI number`);
    },
  );

  maybeIt('an override changes the figure, never who is covered', async () => {
    const ovr = await esiSlip(w, 'ovr');
    expect(ovr.esi_employee).toBe('100.00');
    expect(ovr.esi_exempt).toBe(false);
    const low = await esiSlip(w, 'lowOvr'); // exempt without an override: the override replaces it
    expect(low.esi_employee).toBe('20.00');
    expect(low.esi_exempt).toBe(false);
    for (const k of ['ovrNoIp', 'ovrOver', 'exclOvr']) {
      const s = await esiSlip(w, k); // stored, but never creates eligibility
      expect(s.esi_employee).toBe('0.00');
      expect(s.esi_employer).toBe('0.00');
    }
    const stored = await w.pool.query(
      `select amount::text from public.payroll_run_overrides
        where tenant_id = $1 and field = 'esi_employee' and month = $2`,
      [w.tenant, w.month],
    );
    expect(stored.rows).toHaveLength(
      SCENARIOS.filter((s) => s.override).length,
    );
  });

  maybeIt('a share larger than pay is capped after PF and warned', async () => {
    const s = await esiSlip(w, 'short');
    expect(s.esi_employee).toBe('25600.00'); // gross 28,000 - PF 2,400
    expect(s.net_wages).toBe('0.00');
    const p = await payslipOf(w, 'short');
    expect(p.gross_earnings).toBe('28000.00');
    expect(p.pf_employee).toBe('2400.00');
    expectMoneyAddsUp(p);
    expect(await runWarnings()).toContain(
      `${await nameOf('short')}: ₹4400.00 of ESI could not be deducted this month`,
    );
  });

  maybeIt('the override rules refuse bad input and write nothing', async () => {
    const url = `/api/v1/payroll/employees/${w.employees['e150']}/run-override`;
    const body = {
      month: w.month,
      field: 'esi_employee',
      amount: '5.00',
      acknowledgedLiability: true,
    };
    expect(
      (await putJson(w, url, { ...body, acknowledgedLiability: false }))
        .statusCode,
    ).toBe(422);
    expect(
      (await putJson(w, url, { ...body, amount: '-1.00' })).statusCode,
    ).toBe(422);
    expect((await putJson(w, url, { ...body, field: 'esi' })).statusCode).toBe(
      422,
    );
    const { rows } = await w.pool.query(
      `select 1 from public.payroll_run_overrides where tenant_id = $1 and membership_id = $2`,
      [w.tenant, await membershipOf(w, 'e150')],
    );
    expect(rows).toHaveLength(0);
  });

  maybeIt('running again is idempotent for every employee', async () => {
    const keys = SCENARIOS.map((s) => s.key);
    const before = await Promise.all(keys.map((k) => esiSlip(w, k)));
    const rerun = await runMonth(w);
    expect(rerun.status).toBe('completed');
    latestRun = rerun.id;
    expect(await Promise.all(keys.map((k) => esiSlip(w, k)))).toEqual(before);
  });

  maybeIt('the payslip API carries the ESI shares as numbers', async () => {
    const res = await getJson(w, `/api/v1/payroll/payslips?month=${w.month}`);
    expect(res.statusCode).toBe(200);
    const mid = await membershipOf(w, 'e150');
    const mine = (res.body as any[]).find((p) => p.membershipId === mid);
    expect(mine.esiEmployee).toBe(150);
    expect(mine.esiEmployer).toBe(650);
    expect(mine.deductionLines).toContainEqual({
      source: 'esi_employee',
      amount: 150,
    });
    for (const p of res.body as any[]) {
      expect(typeof p.esiEmployee).toBe('number');
      expect(typeof p.esiEmployer).toBe('number');
    }
  });

  maybeIt(
    'the open month keeps its own rules while a later revision exists; a locked slip never moves',
    async () => {
      const next = w.second as string;
      const gross = {
        wageBase: 'gross',
        wageCeiling: '30000.00',
        dailyWageExemption: '0.00',
        rounding: 'none',
      };
      // a revision for month 2 exists: re-running month 1 must still use month 1's own
      expect((await putEsiConfig(w, `${next}-01`, gross)).statusCode).toBe(200);
      const keys = SCENARIOS.map((s) => s.key);
      const before = await Promise.all(keys.map((k) => esiSlip(w, k)));
      const rerun = await runMonth(w);
      latestRun = rerun.id;
      expect(await Promise.all(keys.map((k) => esiSlip(w, k)))).toEqual(before);
      await approveAndLock(w, latestRun);
      // the locked month's rules are edited afterwards; its slips and a new run cannot change
      expect(
        (await putEsiConfig(w, `${w.month}-01`, { employeeRate: '5.0000' }))
          .statusCode,
      ).toBe(200);
      expect(await Promise.all(keys.map((k) => esiSlip(w, k)))).toEqual(before);
      expect((await startRun(w)).statusCode).toBe(409);
      expect(await Promise.all(keys.map((k) => esiSlip(w, k)))).toEqual(before);
    },
  );

  maybeIt(
    'month 2 follows its own dated rules: Gross base, higher ceiling, no exemption, exact paise',
    async () => {
      const next = w.second as string;
      const bonus = await addLine(w, {
        key: 'bonus',
        label: 'Diwali bonus',
        amount: 9000,
        tag: 'bonus',
        month: next,
      });
      expect(bonus.statusCode).toBe(201);
      expect((await runMonth(w, next)).status).toBe('completed');
      const e = await esiSlip(w, 'e150', next); // gross 28,000 x 0.75%
      expect(e.esi_employee).toBe('210.00');
      expect(e.esi_employer).toBe('910.00');
      expect(e.esi_wages).toBe('28000.00');
      const b = await esiSlip(w, 'bonus', next); // a bonus is not wages on a Gross base either
      expect(b.esi_wages).toBe('28000.00');
      expect(b.esi_employee).toBe('210.00');
      const at = await esiSlip(w, 'atCeiling', next); // 29,400: 220.50 and 955.50, no rounding
      expect(at.esi_employee).toBe('220.50');
      expect(at.esi_employer).toBe('955.50');
      expect((await esiSlip(w, 'overCeiling', next)).esi_employee).toBe(
        '220.51',
      ); // 29,401.40 now under 30,000
      expect((await esiSlip(w, 'ovrOver', next)).esi_employee).toBe('0.00'); // 30,800 is over it
      const low = await esiSlip(w, 'lowPaid', next); // exemption off: now deducted
      expect(low.esi_exempt).toBe(false);
      expect(low.esi_employee).toBe('42.00'); // 5,600 x 0.75%
      expect((await esiSlip(w, 'ovr', next)).esi_employee).toBe('210.00'); // the override was month 1 only
      expect((await esiSlip(w, 'noIp', next)).esi_employee).toBe('0.00');
      expect((await esiSlip(w, 'excluded', next)).esi_employee).toBe('0.00');
      // the capped employee is not carried into month 2: normal share, normal pay, no recovery line
      const sh = await esiSlip(w, 'short', next);
      expect(sh.esi_employee).toBe('210.00');
      expect(
        sh.deduction_lines.some((l) => l.source.startsWith('recovery:')),
      ).toBe(false);
    },
  );

  maybeIt(
    'nearest rounding on a re-run of the open month, both directions',
    async () => {
      const next = w.second as string;
      const gross = {
        wageBase: 'gross',
        wageCeiling: '30000.00',
        dailyWageExemption: '0.00',
        rounding: 'nearest',
      };
      expect((await putEsiConfig(w, `${next}-01`, gross)).statusCode).toBe(200);
      expect((await runMonth(w, next)).status).toBe('completed');
      const frac = await esiSlip(w, 'frac', next); // 28,700 x 0.75% = 215.25 -> 215; employer 932.75 -> 933
      expect(frac.esi_employee).toBe('215.00');
      expect(frac.esi_employer).toBe('933.00');
      const at = await esiSlip(w, 'atCeiling', next); // 220.50 -> 221 (half up); employer 955.50 -> 956
      expect(at.esi_employee).toBe('221.00');
      expect(at.esi_employer).toBe('956.00');
    },
  );

  maybeIt(
    'switching ESI off from a month stops every deduction, for everyone',
    async () => {
      const next = w.second as string;
      const before = await esiSlip(w, 'e150', next);
      expect(
        (await putEsiConfig(w, `${next}-01`, { covered: false })).statusCode,
      ).toBe(200);
      expect((await runMonth(w, next)).status).toBe('completed');
      for (const { key } of SCENARIOS) {
        const s = await esiSlip(w, key, next);
        expect(s.esi_employee).toBe('0.00');
        expect(s.esi_employer).toBe('0.00');
        expect(s.esi_exempt).toBe(false);
        expect(
          s.deduction_lines.some(
            (l) => l.source === 'esi_employee' && l.amount !== '0.00',
          ),
        ).toBe(false);
      }
      const after = await esiSlip(w, 'e150', next);
      expect(paise(after.net_wages) - paise(before.net_wages)).toBe(
        paise(before.esi_employee),
      );
    },
  );
});
