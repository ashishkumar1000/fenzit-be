import { pfWageCeiling } from '../src/payroll/statutory';
import {
  bootWorld,
  IS_REAL_DB,
  must,
  PayrollWorld,
} from './helpers/payroll-world';
import {
  addLine,
  approveAndLock,
  carriedOf,
  expectMoneyAddsUp,
  linesOf,
  paisa,
  payslipOf,
  runMonth,
} from './helpers/payroll-world-ops';

/**
 * XP-8 (28-18) rows 1-6, 16 on a real database: what an extra payment does to
 * the payslip. Each employee carries ONE scenario (Basic 20,000 + HRA 8,000 =
 * gross 28,000; PF 12% of Basic while under the ceiling). Expectations are the
 * requirement's, written as deltas from the plain payslip.
 */
jest.setTimeout(240_000);
const maybeIt = IS_REAL_DB ? it : it.skip;
const B = '20000.00';

describe('extra payments on the run (real DB)', () => {
  let w: PayrollWorld;
  let ceiling: number;
  beforeAll(async () => {
    if (!IS_REAL_DB) return;
    w = await bootWorld(
      [
        { key: 'plain', basic: B },
        { key: 'bonus', basic: B },
        { key: 'overtime', basic: B },
        { key: 'wageOver', basic: B },
        { key: 'wageTwo', basic: B },
        { key: 'wageUnder', basic: B },
        { key: 'recov90', basic: B },
        { key: 'shortfall', basic: B },
        { key: 'leaver', basic: B },
      ],
      { months: 2 },
    );
    ceiling = Number(pfWageCeiling(w.month));
  });
  afterAll(async () => {
    if (w) await w.close();
  });

  const add = async (
    key: string,
    label: string,
    amount: number,
    tag?: 'wage' | 'bonus',
  ) => {
    const res = await addLine(w, { key, label, amount, tag });
    expect(res.statusCode).toBe(201);
  };

  maybeIt('stages every scenario, then the month runs once', async () => {
    const base = await runMonth(w);
    expect(base.status).toBe('completed');
    const plain = await payslipOf(w, 'plain');
    expect(plain.gross_earnings).toBe('28000.00');
    expect(plain.pf_employee).toBe('2400.00');

    await add('bonus', 'Festival bonus', 5000); // row 1
    await add('overtime', 'Overtime 10 Nov', 10000); // row 2
    await add('overtime', 'Overtime 15 Nov', 10000);
    await add('wageOver', 'Arrear for earlier month', 10000, 'wage'); // row 3
    await add('wageTwo', 'Arrear one', 4000, 'wage');
    await add('wageTwo', 'Arrear two', 3000, 'wage');
    await add('wageUnder', 'Small arrear', 2000, 'wage');
    await add('recov90', 'Advance recovery', -25200); // row 4: 90% of gross
    await add('shortfall', 'Large recovery', -27000); // row 5
    await add('leaver', 'Final settlement recovery', -27000); // row 16
    must(
      await w.admin
        .from('memberships')
        .update({ exit_date: `${w.month}-28` })
        .eq('user_id', w.employees['leaver']),
    );
    expect((await runMonth(w)).status).toBe('completed');
  });

  maybeIt(
    'row 1: a bonus adds to gross, PF is unchanged, the line is Applied once',
    async () => {
      const p = await payslipOf(w, 'bonus');
      expect(p.gross_earnings).toBe('33000.00');
      expect(p.pf_employee).toBe('2400.00');
      expect(
        p.earning_lines.filter((l) => l.name === 'Festival bonus'),
      ).toEqual([{ name: 'Festival bonus', amount: '5000.00' }]);
      expect(await linesOf(w, 'bonus')).toEqual([
        { label: 'Festival bonus', amount: '5000.00', status: 'applied' },
      ]);
      expectMoneyAddsUp(p);
    },
  );

  maybeIt(
    'row 2: two labelled lines are two payslip rows with exactly those labels; the month adds 20,000',
    async () => {
      const p = await payslipOf(w, 'overtime');
      const names = p.earning_lines.map((l) => l.name);
      expect(names).toContain('Overtime 10 Nov');
      expect(names).toContain('Overtime 15 Nov');
      expect(names.some((n) => n.toLowerCase().includes('off-cycle'))).toBe(
        false,
      );
      expect(p.gross_earnings).toBe('48000.00');
      expectMoneyAddsUp(p);
    },
  );

  maybeIt(
    'row 3: earlier-month pay over the PF ceiling pays PF of exactly 12% x ceiling; the excess is still paid',
    async () => {
      const pfCap = (0.12 * ceiling).toFixed(2);
      const one = await payslipOf(w, 'wageOver');
      expect(one.pf_employee).toBe(pfCap);
      expect(one.gross_earnings).toBe('38000.00');
      // two lines share the headroom: 20,000 + 4,000 + 3,000 = 27,000 > ceiling
      const two = await payslipOf(w, 'wageTwo');
      expect(two.pf_employee).toBe(pfCap);
      expect(two.gross_earnings).toBe('35000.00');
      // under the ceiling: 22,000 -> 12% of 22,000
      const under = await payslipOf(w, 'wageUnder');
      expect(under.pf_employee).toBe((0.12 * 22000).toFixed(2));
      for (const k of ['wageOver', 'wageTwo', 'wageUnder']) {
        expectMoneyAddsUp(await payslipOf(w, k));
      }
    },
  );

  maybeIt(
    'row 4: a recovery of 90% of gross is deducted in full and the note says so',
    async () => {
      const p = await payslipOf(w, 'recov90');
      expect(p.gross_earnings).toBe('28000.00');
      expect(
        p.deduction_lines.some(
          (d) =>
            d.source.startsWith('offcycle-recovery:') &&
            d.amount === '25200.00',
        ),
      ).toBe(true);
      expect(p.net_wages).toBe('400.00');
      expect(p.extras_note).toMatchObject({ recoveredThisMonth: '25200.00' });
      expectMoneyAddsUp(p);
      expect(await carriedOf(w, 'recov90')).toEqual([]);
    },
  );

  maybeIt(
    'row 5: a recovery above what pay can cover takes PF first, nets to zero, and raises the rest once',
    async () => {
      const p = await payslipOf(w, 'shortfall');
      expect(p.net_wages).toBe('0.00');
      expect(p.pf_employee).toBe('2400.00');
      expectMoneyAddsUp(p);
      // 28,000 - PF 2,400 = 25,600 collected; 27,000 - 25,600 = 1,400 carried
      expect(p.extras_note).toMatchObject({
        recoveredThisMonth: '25600.00',
        carriedToNextRun: '1400.00',
      });
      const carried = await carriedOf(w, 'shortfall');
      expect(carried).toEqual([
        { month_raised: w.month, original: '1400.00', outstanding: '1400.00' },
      ]);
    },
  );

  maybeIt(
    'row 6: running the month again neither raises nor collects twice',
    async () => {
      expect((await runMonth(w)).status).toBe('completed');
      expect(await carriedOf(w, 'shortfall')).toEqual([
        { month_raised: w.month, original: '1400.00', outstanding: '1400.00' },
      ]);
      const p = await payslipOf(w, 'shortfall');
      expect(p.net_wages).toBe('0.00');
      expect(p.extras_note).toMatchObject({ carriedToNextRun: '1400.00' });
    },
  );

  maybeIt(
    'row 5 (next run): the next month collects the carried amount once, then nothing is outstanding',
    async () => {
      const first = await runMonth(w);
      await approveAndLock(w, first.id);
      const second = await runMonth(w, w.second as string);
      expect(second.status).toBe('completed');
      const p = await payslipOf(w, 'shortfall', w.second as string);
      const carriedRows = p.deduction_lines.filter(
        (d) => d.source === `recovery:${w.month}`,
      );
      expect(carriedRows.map((d) => d.amount)).toEqual(['1400.00']);
      const rows = await carriedOf(w, 'shortfall');
      expect(rows).toEqual([
        { month_raised: w.month, original: '1400.00', outstanding: '0.00' },
      ]);
      expectMoneyAddsUp(p);
    },
  );

  maybeIt(
    "row 16: a leaver's final run deducts to net zero and carries nothing",
    async () => {
      const p = await payslipOf(w, 'leaver');
      expect(p.net_wages).toBe('0.00');
      expect(paisa(p.total_deductions)).toBe(paisa(p.gross_earnings));
      expect(await carriedOf(w, 'leaver')).toEqual([]);
      expect(Number(p.extras_note?.carriedToNextRun ?? 0)).toBe(0);
      expectMoneyAddsUp(p);
    },
  );

  // Last on purpose: a head applies to every employee in the company.
  maybeIt(
    'row 5c: a deduction head above half of gross is taken in full, nothing is scaled down',
    async () => {
      const head = await w.app.inject({
        method: 'POST',
        url: '/api/v1/payroll/deduction-heads',
        headers: w.ownerHeaders(),
        payload: {
          name: 'Big Head',
          kind: 'percent',
          amount: '60',
          basis: 'gross',
          effectiveFrom: `${w.second}-01`,
        },
      });
      expect(head.statusCode).toBe(201);
      expect((await runMonth(w, w.second as string)).status).toBe('completed');
      const p = await payslipOf(w, 'plain', w.second as string);
      // 28,000 gross - PF 2,400 - 60% of gross 16,800 = 8,800
      expect(p.pf_employee).toBe('2400.00');
      expect(p.deduction_lines.map((d) => d.amount)).toContain('16800.00');
      expect(p.net_wages).toBe('8800.00');
      expectMoneyAddsUp(p);
    },
  );
});
