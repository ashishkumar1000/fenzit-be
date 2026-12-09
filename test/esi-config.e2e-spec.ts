import { bootWorld, IS_REAL_DB, PayrollWorld } from './helpers/payroll-world';
import {
  auditCount,
  getJson,
  GOV,
  putEsiConfig,
  putJson,
} from './helpers/esi-world';

/**
 * ESI-5 (config half): the ESI settings, exclusions, ESI number and the
 * deduction-head rule on a real database. Requirement-first: bad input is
 * refused with nothing written, one company never reaches another's rows,
 * and only a company admin may touch any of it.
 */
jest.setTimeout(240_000);
const maybeIt = IS_REAL_DB ? it : it.skip;
const CONFIG = '/api/v1/payroll/esi-config';

describe('ESI configuration (real DB)', () => {
  let w: PayrollWorld;
  beforeAll(async () => {
    if (!IS_REAL_DB) return;
    w = await bootWorld([{ key: 'one', basic: '10000.00' }]);
  });
  afterAll(async () => {
    if (w) await w.close();
  });
  const eff = () => `${w.month}-01`;

  maybeIt('a fresh company has no rows and sees the defaults', async () => {
    const res = await getJson(w, CONFIG);
    expect(res.statusCode).toBe(200);
    expect(res.body.rows).toEqual([]);
    expect(res.body.defaults).toMatchObject({
      employeeRate: '0.7500',
      employerRate: '3.2500',
      wageCeiling: '21000.00',
      dailyWageExemption: '176.00',
      wageBase: 'basic',
      rounding: 'up',
    });
  });

  maybeIt('a save missing fields is refused and writes nothing', async () => {
    const res = await putJson(w, CONFIG, {
      effectiveFrom: eff(),
      covered: true,
    });
    expect(res.statusCode).toBe(422);
    expect((await getJson(w, CONFIG)).body.rows).toEqual([]);
  });

  maybeIt.each([
    ['rate below 0', { employeeRate: '-1' }],
    ['rate above 100', { employerRate: '100.5' }],
    ['rate with 5 decimals', { employeeRate: '0.12345' }],
    ['rate as words', { employeeRate: 'abc' }],
    ['empty rate', { employerRate: '' }],
    ['ceiling zero', { wageCeiling: '0.00' }],
    ['ceiling as words', { wageCeiling: 'abc' }],
    ['ceiling above 1 crore', { wageCeiling: '20000000.00' }],
    ['exemption above 1 crore', { dailyWageExemption: '20000000.00' }],
    ['unknown wage base', { wageBase: 'net' }],
    ['unknown rounding', { rounding: 'down' }],
    ['covered as text', { covered: 'yes' }],
    ['not a calendar date', { effectiveFrom: '2026-02-30' }],
    ['missing date', { effectiveFrom: undefined }],
    ['rate as a JSON number', { employeeRate: 0.75 }],
    ['rate with an exponent', { employeeRate: '1e2' }],
    ['rate with a comma', { employeeRate: '0,75' }],
    ['negative ceiling', { wageCeiling: '-21000.00' }],
    ['negative exemption', { dailyWageExemption: '-1.00' }],
  ])('malformed: %s is refused, nothing written', async (_n, over) => {
    const res = await putEsiConfig(w, eff(), over);
    expect(res.statusCode).toBe(422);
    expect((await getJson(w, CONFIG)).body.rows).toEqual([]);
  });

  maybeIt(
    'the database itself refuses the same bad values (check violation)',
    async () => {
      const insert = (over: Record<string, string>, date: string) => {
        const c = {
          employee_rate: '0.75',
          employer_rate: '3.25',
          wage_ceiling: '21000',
          daily_wage_exemption: '176',
          wage_base: 'basic',
          rounding: 'up',
          ...over,
        };
        return w.pool.query(
          `insert into public.payroll_esi_config
           (tenant_id, effective_from, covered, employee_rate, employer_rate,
            wage_ceiling, daily_wage_exemption, wage_base, rounding)
         values ($1, $8, true, $2, $3, $4, $5, $6, $7)`,
          [
            w.tenant,
            c.employee_rate,
            c.employer_rate,
            c.wage_ceiling,
            c.daily_wage_exemption,
            c.wage_base,
            c.rounding,
            date,
          ],
        );
      };
      // positive control: the harness insert is valid, so every refusal below is the rule
      await insert({}, '2020-01-01');
      await expect(insert({}, '2020-01-01')).rejects.toMatchObject({
        code: '23505',
      }); // one row per date
      for (const [over, name] of [
        [{ employee_rate: '101' }, 'employee_rate'],
        [{ employer_rate: '-0.5' }, 'employer_rate'],
        [{ wage_ceiling: '0' }, 'wage_ceiling'],
        [{ daily_wage_exemption: '-1' }, 'daily_wage_exemption'],
        [{ wage_base: 'net' }, 'wage_base'],
        [{ rounding: 'down' }, 'rounding'],
      ] as const) {
        await expect(insert({ ...over }, '2020-02-01')).rejects.toMatchObject({
          code: '23514',
          constraint: expect.stringContaining(name),
        });
      }
      await w.pool.query(
        `delete from public.payroll_esi_config where tenant_id = $1 and effective_from = '2020-01-01'`,
        [w.tenant],
      );
    },
  );

  maybeIt('a full save writes one row and one audit entry', async () => {
    const res = await putEsiConfig(w, eff());
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ effectiveFrom: eff(), ...GOV });
    expect((await getJson(w, CONFIG)).body.rows).toHaveLength(1);
    expect(await auditCount(w, 'payroll.esi_config_saved')).toBe(1);
    const { rows } = await w.pool.query(
      `select actor_user_id, details from public.audit_log
        where tenant_id = $1 and action = 'payroll.esi_config_saved'`,
      [w.tenant],
    );
    expect(rows[0].actor_user_id).toBe(w.owner);
    expect(rows[0].details).toMatchObject({
      effective_from: eff(),
      rounding: 'up',
      employeeRate: '0.7500',
    });
  });

  maybeIt('saving the identical revision again changes nothing', async () => {
    const again = await putEsiConfig(w, eff());
    expect(again.statusCode).toBe(200);
    expect((await getJson(w, CONFIG)).body.rows).toHaveLength(1);
    expect(await auditCount(w, 'payroll.esi_config_saved')).toBe(1);
  });

  maybeIt(
    'changing any one field replaces the same-dated row; the audit keeps old and new',
    async () => {
      const res = await putEsiConfig(w, eff(), { rounding: 'nearest' });
      expect(res.statusCode).toBe(200);
      const rows = (await getJson(w, CONFIG)).body.rows;
      expect(rows).toHaveLength(1);
      expect(rows[0].rounding).toBe('nearest');
      expect(await auditCount(w, 'payroll.esi_config_saved')).toBe(2);
      const latest = await w.pool.query(
        `select details from public.audit_log
        where tenant_id = $1 and action = 'payroll.esi_config_saved'
        order by created_at desc limit 1`,
        [w.tenant],
      );
      expect(latest.rows[0].details).toMatchObject({
        rounding: 'nearest',
        previous: { rounding: 'up' },
      });
      for (const over of [
        { wageBase: 'gross' },
        { wageCeiling: '25000.00' },
        { dailyWageExemption: '0.00' },
        { employeeRate: '1.0000' },
        { employerRate: '4.0000' },
        { covered: false },
      ]) {
        expect((await putEsiConfig(w, eff(), over)).statusCode).toBe(200);
        const [key] = Object.keys(over);
        expect(((await getJson(w, CONFIG)).body.rows[0] as any)[key]).toBe(
          (over as any)[key],
        );
      }
      expect((await putEsiConfig(w, eff())).statusCode).toBe(200); // back to the defaults
      expect((await getJson(w, CONFIG)).body.rows[0]).toMatchObject(GOV);
    },
  );

  maybeIt(
    'the accepted edges: rates 0 and 100, a ceiling of exactly 1 crore',
    async () => {
      const ok = await putEsiConfig(w, eff(), {
        employeeRate: '0.0000',
        employerRate: '100.0000',
        wageCeiling: '10000000.00',
        dailyWageExemption: '10000000.00',
      });
      expect(ok.statusCode).toBe(200);
      expect((await putEsiConfig(w, eff())).statusCode).toBe(200); // back to the defaults
    },
  );

  maybeIt(
    'two saves for the same date at once leave exactly one row',
    async () => {
      const both = await Promise.all([
        putEsiConfig(w, eff(), { rounding: 'nearest' }),
        putEsiConfig(w, eff(), { rounding: 'none' }),
      ]);
      for (const r of both) expect(r.statusCode).toBeLessThan(500);
      expect((await getJson(w, CONFIG)).body.rows).toHaveLength(1);
      expect((await putEsiConfig(w, eff())).statusCode).toBe(200);
    },
  );

  maybeIt('a differently dated save adds a row, oldest first', async () => {
    const later = `${w.month}-01`.replace(
      /^(\d{4})/,
      (y) => `${Number(y) + 1}`,
    );
    expect((await putEsiConfig(w, later, { covered: false })).statusCode).toBe(
      200,
    );
    const rows = (await getJson(w, CONFIG)).body.rows;
    expect(rows.map((r: any) => r.effectiveFrom)).toEqual([eff(), later]);
  });
});
