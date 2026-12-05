import { annualTax, tdsPerMonth } from '../src/payroll/statutory';
import { monthsEmployedInFy } from '../src/payroll/run-math';
import { bootWorld, IS_REAL_DB, PayrollWorld } from './helpers/payroll-world';
import {
  addLine,
  approveAndLock,
  expectMoneyAddsUp,
  linesOf,
  membershipOf,
  payslipOf,
  runMonth,
} from './helpers/payroll-world-ops';

/**
 * XP-8 (28-18) rows 5a, 5b, 10, 11, 14, 15 on a real database: the rules that
 * keep an extra payment honest at entry, and how its money reaches the FY
 * tax and the payslip. Gross for the 20,000-Basic employee is 28,000.
 */
jest.setTimeout(240_000);
const maybeIt = IS_REAL_DB ? it : it.skip;

describe('extra payment entry rules (real DB)', () => {
  let w: PayrollWorld;
  beforeAll(async () => {
    if (!IS_REAL_DB) return;
    w = await bootWorld(
      [
        { key: 'a', basic: '20000.00' },
        { key: 'dup', basic: '20000.00' },
        { key: 'rich', basic: '100000.00' },
        { key: 'corr', basic: '20000.00' },
        { key: 'two', basic: '20000.00' },
      ],
      { months: 2 },
    );
  });
  afterAll(async () => {
    if (w) await w.close();
  });

  const rowCount = async (key: string): Promise<number> =>
    (await linesOf(w, key)).length;

  maybeIt(
    "row 5a: a recovery above the month's gross is refused, names the most allowed, saves nothing",
    async () => {
      const res = await addLine(w, {
        key: 'a',
        label: 'Too much',
        amount: -28000.01,
      });
      expect(res.statusCode).toBe(422);
      expect(res.body.error_code).toBe('RECOVERY_MORE_THAN_PAY');
      expect(res.body.message).toContain('₹28,000.00');
      expect(await rowCount('a')).toBe(0);
      // exactly at gross is allowed (boundary)
      const ok = await addLine(w, {
        key: 'a',
        label: 'Exactly gross',
        amount: -28000,
      });
      expect(ok.statusCode).toBe(201);
      expect(await rowCount('a')).toBe(1);
    },
  );

  maybeIt(
    'row 5b: two parallel recoveries that together exceed gross: one saved, one refused',
    async () => {
      const [x, y] = await Promise.all([
        addLine(w, { key: 'dup', label: 'Race one', amount: -15000 }),
        addLine(w, { key: 'dup', label: 'Race two', amount: -15000 }),
      ]);
      expect([x.statusCode, y.statusCode].sort()).toEqual([201, 422]);
      expect(await rowCount('dup')).toBe(1);
    },
  );

  maybeIt(
    'row 10: the same reason in another letter case or with spaces is a 409; nothing extra is saved',
    async () => {
      const first = await addLine(w, {
        key: 'dup',
        label: ' diwali bonus ',
        amount: 100,
      });
      expect(first.statusCode).toBe(201);
      const second = await addLine(w, {
        key: 'dup',
        label: 'Diwali Bonus',
        amount: 100,
      });
      expect(second.statusCode).toBe(409);
      expect(second.body.error_code).toBe('DUPLICATE_RESOURCE');
      expect(
        (await linesOf(w, 'dup')).filter((l) =>
          l.label.toLowerCase().includes('diwali'),
        ),
      ).toHaveLength(1);
    },
  );

  maybeIt(
    'row 15: two recoveries with different reasons are two distinct deduction rows',
    async () => {
      expect(
        (await addLine(w, { key: 'two', label: 'Advance', amount: -1000 }))
          .statusCode,
      ).toBe(201);
      expect(
        (await addLine(w, { key: 'two', label: 'Damaged tool', amount: -2000 }))
          .statusCode,
      ).toBe(201);
      // the dup/a recoveries were refused-or-raced above; clear them so the run is plain
      await w.pool.query(
        `delete from public.payroll_off_cycle_lines where tenant_id = $1 and label in ('Exactly gross','Race one','Race two')`,
        [w.tenant],
      );
      // row 11 input: a bonus for the high earner; row 14 input: a bonus in month one
      expect(
        (
          await addLine(w, {
            key: 'rich',
            label: 'Annual bonus',
            amount: 500000,
          })
        ).statusCode,
      ).toBe(201);
      expect(
        (
          await addLine(w, {
            key: 'corr',
            label: 'October bonus',
            amount: 3000,
          })
        ).statusCode,
      ).toBe(201);
      expect((await runMonth(w)).status).toBe('completed');
      const p = await payslipOf(w, 'two');
      const rec = p.deduction_lines.filter((d) =>
        d.source.startsWith('offcycle-recovery:'),
      );
      expect(rec).toHaveLength(2);
      expect(
        rec.map((d) => d.source.split(':').slice(2).join(':')).sort(),
      ).toEqual(['Advance', 'Damaged tool']);
      expect(rec.map((d) => d.amount).sort()).toEqual(['1000.00', '2000.00']);
      expectMoneyAddsUp(p);
    },
  );

  maybeIt(
    'row 11: a bonus joins the FY tax: month TDS is the tax on the full annual incl. the bonus, spread over the remaining months',
    async () => {
      const months = monthsEmployedInFy(`${w.month}-01`, null);
      const annual = 140000 * months + 500000;
      const total = annualTax((annual - 75000).toFixed(2)).total;
      const first = await payslipOf(w, 'rich');
      expect(first.tds).toBe(tdsPerMonth(total, months));
      expectMoneyAddsUp(first);
      // lock month one, run month two: the spread continues from what was deducted
      const run = await runMonth(w); // re-run keeps month one final-able
      await approveAndLock(w, run.id);
      expect((await runMonth(w, w.second as string)).status).toBe('completed');
      const next = await payslipOf(w, 'rich', w.second as string);
      const remaining = (Number(total) - Number(first.tds)).toFixed(2);
      expect(next.tds).toBe(tdsPerMonth(remaining, months - 1));
    },
  );

  maybeIt(
    'row 14: fixing a paid line is a new −500 line in the next month; both stay on record, no link between them',
    async () => {
      expect(await linesOf(w, 'corr')).toEqual([
        { label: 'October bonus', amount: '3000.00', status: 'applied' },
      ]);
      const fix = await addLine(w, {
        key: 'corr',
        label: 'Correction for October bonus',
        amount: -500,
        month: w.second as string,
      });
      expect(fix.statusCode).toBe(201);
      expect(await linesOf(w, 'corr', w.second as string)).toEqual([
        {
          label: 'Correction for October bonus',
          amount: '-500.00',
          status: 'staged',
        },
      ]);
      const audit = await w.pool.query(
        `select count(*)::int as n from public.audit_log where tenant_id = $1 and target_user_id = $2`,
        [w.tenant, w.employees['corr']],
      );
      expect(audit.rows[0].n).toBeGreaterThanOrEqual(2);
      const cols = await w.pool.query(
        `select column_name from information_schema.columns
        where table_schema = 'public' and table_name = 'payroll_off_cycle_lines'
          and (column_name like '%corrects%' or column_name like '%parent%'
               or column_name like '%linked%' or column_name like '%related%')`,
      );
      expect(cols.rows).toEqual([]);
      expect(await membershipOf(w, 'corr')).toBeTruthy();
    },
  );
});
