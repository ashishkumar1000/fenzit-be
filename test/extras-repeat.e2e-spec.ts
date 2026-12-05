import { nextMonth } from '../src/payroll/run-window';
import {
  bootWorld,
  IS_REAL_DB,
  must,
  PayrollWorld,
} from './helpers/payroll-world';
import { addLine, approveAndLock, runMonth } from './helpers/payroll-world-ops';

/**
 * XP-8 (28-18) rows 18, 19, 20 on a real database: an extra payment that
 * repeats every month. (The spec's "3 runs" becomes 2: only ended months can
 * run, and the database clock leaves two.)
 */
jest.setTimeout(240_000);
const maybeIt = IS_REAL_DB ? it : it.skip;

describe('repeating extra payments (real DB)', () => {
  let w: PayrollWorld;
  beforeAll(async () => {
    if (!IS_REAL_DB) return;
    w = await bootWorld(
      [
        { key: 'rep', basic: '20000.00' },
        { key: 'bad', basic: '20000.00' },
        { key: 'leaves', basic: '20000.00' },
      ],
      { months: 2 },
    );
  });
  afterAll(async () => {
    if (w) await w.close();
  });

  const rows = async (label: string) =>
    (
      await w.pool.query<{
        month: string;
        status: string;
        group: string | null;
      }>(
        `select month, status, repeat_group_id::text as "group"
           from public.payroll_off_cycle_lines
          where tenant_id = $1 and label = $2 order by month`,
        [w.tenant, label],
      )
    ).rows;
  const audits = async (action: string) =>
    (
      await w.pool.query<{ n: number }>(
        `select count(*)::int as n from public.audit_log where tenant_id = $1 and action = $2`,
        [w.tenant, action],
      )
    ).rows[0].n;

  maybeIt(
    'row 19: 13 months is refused with plain copy and saves nothing',
    async () => {
      const res = await addLine(w, {
        key: 'bad',
        label: 'Too long',
        amount: 100,
        repeatMonths: 13,
      });
      expect(res.statusCode).toBe(422);
      expect(JSON.stringify(res.body)).toContain('Repeat for 2 to 12 months');
      expect(await rows('Too long')).toEqual([]);
    },
  );

  maybeIt(
    'row 19: a repeat over a month that already has the same reason is refused naming the month; no rows',
    async () => {
      expect(
        (
          await addLine(w, {
            key: 'bad',
            label: 'Allowance',
            amount: 100,
            month: w.second as string,
          })
        ).statusCode,
      ).toBe(409);
      expect(
        (await addLine(w, { key: 'bad', label: 'Allowance', amount: 100 }))
          .statusCode,
      ).toBe(201);
      const res = await addLine(w, {
        key: 'bad',
        label: 'Allowance',
        amount: 100,
        repeatMonths: 3,
      });
      expect(res.statusCode).toBe(409);
      expect(res.body.error_code).toBe('DUPLICATE_RESOURCE');
      expect(await rows('Allowance')).toHaveLength(1); // only the first single add
    },
  );

  maybeIt(
    'row 18: repeat for 12 months makes 12 lines in one group; cancelling the rest keeps the paid months',
    async () => {
      const res = await addLine(w, {
        key: 'rep',
        label: 'Transport',
        amount: 2000,
        repeatMonths: 12,
      });
      expect(res.statusCode).toBe(201);
      expect(res.body.lines).toHaveLength(12);
      const made = await rows('Transport');
      expect(made).toHaveLength(12);
      expect(new Set(made.map((r) => r.month)).size).toBe(12);
      expect(new Set(made.map((r) => r.group)).size).toBe(1);
      expect(await audits('payroll.offcycle_repeat_staged')).toBe(1);

      // two months run and lock/applied: October and November
      const first = await runMonth(w);
      expect(first.status).toBe('completed');
      await w.pool.query(
        `delete from public.payroll_off_cycle_lines where tenant_id = $1 and label = 'Allowance'`,
        [w.tenant],
      );
      const rerun = await runMonth(w);
      await approveAndLock(w, rerun.id);
      expect((await runMonth(w, w.second as string)).status).toBe('completed');
      expect(
        (await rows('Transport')).filter((r) => r.status === 'applied'),
      ).toHaveLength(2);

      const group = made[0].group;
      const cancel = await w.app.inject({
        method: 'DELETE',
        url: `/api/v1/payroll/off-cycle-lines/repeat-groups/${group}`,
        headers: w.ownerHeaders(),
      });
      expect(cancel.statusCode).toBe(204);
      const left = await rows('Transport');
      expect(left).toHaveLength(2);
      expect(left.every((r) => r.status === 'applied')).toBe(true);
      expect(await audits('payroll.offcycle_repeat_cancelled')).toBe(1);
      // nothing left to cancel: a second cancel is a clear refusal, not a crash
      const again = await w.app.inject({
        method: 'DELETE',
        url: `/api/v1/payroll/off-cycle-lines/repeat-groups/${group}`,
        headers: w.ownerHeaders(),
      });
      expect([404, 422]).toContain(again.statusCode);
    },
  );

  maybeIt(
    'row 20: an employee who leaves mid-repeat has the later months flagged as needing attention',
    async () => {
      // October is locked above, so November is now the salary month: the repeat starts there.
      const start = w.second as string;
      const res = await addLine(w, {
        key: 'leaves',
        label: 'Meal card',
        amount: 500,
        repeatMonths: 6,
        month: start,
      });
      if (res.statusCode !== 201) throw new Error(JSON.stringify(res.body));
      const second = nextMonth(start);
      const exit = `${second}-15`;
      must(
        await w.admin
          .from('memberships')
          .update({ exit_date: exit })
          .eq('user_id', w.employees['leaves'])
          .eq('tenant_id', w.tenant),
      );
      const list = await w.app.inject({
        method: 'GET',
        url: `/api/v1/payroll/off-cycle-lines?membershipId=${res.body.lines[0].membershipId}`,
        headers: w.ownerHeaders(),
      });
      expect(list.statusCode).toBe(200);
      const lines = JSON.parse(list.body) as Array<{
        month: string;
        employeeLeftOn: string | null;
      }>;
      const flagged = lines
        .filter((l) => l.employeeLeftOn !== null)
        .map((l) => l.month);
      expect(flagged.length).toBe(4); // months 3..6 start after the exit month
      expect(
        lines
          .filter((l) => l.employeeLeftOn === null)
          .map((l) => l.month)
          .sort(),
      ).toEqual([start, second]);
      expect(flagged.every((m) => m > second)).toBe(true);
    },
  );
});
