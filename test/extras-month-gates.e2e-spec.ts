import { payrollRunAdvisoryKey } from '../src/common/pg/advisory-keys';
import {
  bootWorld,
  IS_REAL_DB,
  must,
  PayrollWorld,
} from './helpers/payroll-world';
import {
  addLine,
  approveAndLock,
  awaitRun,
  linesOf,
  membershipOf,
  payslipOf,
  runMonth,
  startRun,
} from './helpers/payroll-world-ops';

/**
 * XP-8 (28-18) rows 7, 8, 9, 12, 13, 17 on a real database: which month an
 * extra payment may enter, what a run does with a line it cannot pay, and
 * what the lock insists on. Months come from the database clock.
 */
jest.setTimeout(240_000);
const maybeIt = IS_REAL_DB ? it : it.skip;

describe('extra payments and the salary month (real DB)', () => {
  let w: PayrollWorld;
  beforeAll(async () => {
    if (!IS_REAL_DB) return;
    w = await bootWorld(
      [
        { key: 'stay', basic: '20000.00' },
        { key: 'gone', basic: '20000.00' },
        { key: 'late', basic: '20000.00' },
        { key: 'edit', basic: '20000.00' },
      ],
      { months: 2 },
    );
  });
  afterAll(async () => {
    if (w) await w.close();
  });

  const status = async (month = w.month) => {
    const res = await w.app.inject({
      method: 'GET',
      url: `/api/v1/payroll/months/${month}`,
      headers: w.ownerHeaders(),
    });
    return JSON.parse(res.body);
  };
  const lock = async (month = w.month) => {
    const res = await w.app.inject({
      method: 'POST',
      url: `/api/v1/payroll/months/${month}/lock`,
      headers: w.ownerHeaders(),
    });
    return { statusCode: res.statusCode, body: JSON.parse(res.body) };
  };

  maybeIt(
    'row 8: a single add to any month but the salary month is refused and saves nothing',
    async () => {
      const res = await addLine(w, {
        key: 'stay',
        label: 'Wrong month',
        amount: 100,
        month: w.second as string,
      });
      expect(res.statusCode).toBe(409); // owner decision D3 (2026-12-03): 409, not the spec's 422
      expect(res.body.error_code).toBe('PAYROLL_NOT_SALARY_MONTH');
      expect(res.body.message).toMatch(/^Extra payments can only be added to /);
      expect(await linesOf(w, 'stay', w.second as string)).toEqual([]);
    },
  );

  maybeIt(
    'row 9: company midnight is the day boundary (31 Oct 23:59 vs 1 Nov 00:00 IST)',
    async () => {
      const day = async (instant: string) =>
        (
          await w.pool.query<{ d: string }>(
            `select ((timestamptz '${instant}') at time zone 'Asia/Kolkata')::date::text as d`,
          )
        ).rows[0].d;
      expect(await day('2026-10-31 18:29:59+00')).toBe('2026-10-31'); // 23:59:59 IST
      expect(await day('2026-10-31 18:30:00+00')).toBe('2026-11-01'); // 00:00:00 IST
      // the tenant's own clock reads in its timezone, and the salary month is the month before it
      const s = await status();
      expect(s.month).toBe(w.month);
      expect(s.runnableMonth).toBe(w.month);
    },
  );

  maybeIt(
    'row 7: an employee removed after staging is left Staged; the run completes, says so, and the lock waits until it is cancelled',
    async () => {
      const added = await addLine(w, {
        key: 'gone',
        label: 'For a leaver',
        amount: 1000,
      });
      expect(added.statusCode).toBe(201);
      must(
        await w.admin
          .from('memberships')
          .update({ status: 'removed' })
          .eq('user_id', w.employees['gone'])
          .eq('tenant_id', w.tenant),
      );
      const run = await runMonth(w);
      expect(run.status).toBe('completed');
      const orphaned = (run.summary?.['offCycle'] as { orphaned: unknown[] })
        .orphaned;
      expect(orphaned).toHaveLength(1);
      expect((await linesOf(w, 'gone'))[0].status).toBe('staged');
      const audit = await w.pool.query(
        `select count(*)::int as n from public.audit_log where tenant_id = $1 and action = 'payroll.offcycle_skipped'`,
        [w.tenant],
      );
      expect(audit.rows[0].n).toBe(1);
      // the reminder counts it, and the lock is refused
      expect((await status()).stagedExtras.count).toBe(1);
      const refused = await lock();
      expect(refused.statusCode).toBe(409);
      expect(refused.body.error_code).toBe('PAYROLL_EXTRAS_NOT_IN_RUN');
      // cancel it (the Employee has left) and the lock goes through
      const gone = (
        await w.pool.query(
          `select id from public.payroll_off_cycle_lines where tenant_id = $1 and label = 'For a leaver'`,
          [w.tenant],
        )
      ).rows[0].id;
      const cancel = await w.app.inject({
        method: 'DELETE',
        url: `/api/v1/payroll/off-cycle-lines/${gone}`,
        headers: w.ownerHeaders(),
      });
      expect(cancel.statusCode).toBe(204);
      expect((await status()).stagedExtras.count).toBe(0);
      // the extras blocker is lifted: the month status no longer names an extra payment as the reason
      expect(String((await status()).lockBlockedReason ?? '')).not.toMatch(
        /extra/i,
      );
    },
  );

  maybeIt(
    'row 13: a line added after the run stays Staged, blocks the lock, and the re-run applies it so the lock succeeds',
    async () => {
      expect(
        (await addLine(w, { key: 'late', label: 'Added late', amount: 2500 }))
          .statusCode,
      ).toBe(201);
      const s = await status();
      expect(s.stagedExtras).toMatchObject({ count: 1, notInLastRun: 1 });
      expect(s.approval.state).toBe('pending'); // an extra after the run demotes the approval (28-19)
      const refused = await lock();
      expect(refused.statusCode).toBe(409);
      expect(refused.body.error_code).toBe('PAYROLL_EXTRAS_NOT_IN_RUN');
      expect((await linesOf(w, 'late'))[0].status).toBe('staged');
      expect((await runMonth(w)).status).toBe('completed');
      expect((await linesOf(w, 'late'))[0].status).toBe('applied');
      expect((await payslipOf(w, 'late')).gross_earnings).toBe('30500.00');
    },
  );

  maybeIt(
    'row 17: an Applied line cannot be edited or cancelled; the answer points to a new line in the salary month',
    async () => {
      const id = (
        await w.pool.query(
          `select id from public.payroll_off_cycle_lines where tenant_id = $1 and label = 'Added late'`,
          [w.tenant],
        )
      ).rows[0].id;
      const edit = await w.app.inject({
        method: 'PATCH',
        url: `/api/v1/payroll/off-cycle-lines/${id}`,
        headers: w.ownerHeaders(),
        payload: { amount: 1 },
      });
      expect(edit.statusCode).toBe(422);
      expect(JSON.parse(edit.body).message).toMatch(
        /already on the .* payslips. To fix it, add a new line in /,
      );
      const del = await w.app.inject({
        method: 'DELETE',
        url: `/api/v1/payroll/off-cycle-lines/${id}`,
        headers: w.ownerHeaders(),
      });
      expect(del.statusCode).toBe(422);
      expect(JSON.parse(del.body).message).toMatch(/add a new line in /);
      expect((await linesOf(w, 'late'))[0]).toMatchObject({
        amount: '2500.00',
        status: 'applied',
      });
    },
  );

  maybeIt(
    'row 12: a line changed while the run calculates fails the run cleanly; no payslip is replaced and the line stays Staged',
    async () => {
      expect(
        (
          await addLine(w, {
            key: 'edit',
            label: 'Edited mid-run',
            amount: 1000,
          })
        ).statusCode,
      ).toBe(201);
      expect((await runMonth(w)).status).toBe('completed');
      const before = await payslipOf(w, 'edit');
      expect(before.gross_earnings).toBe('29000.00');
      await w.pool.query(
        `update public.payroll_off_cycle_lines set status = 'staged' where tenant_id = $1 and label = 'Edited mid-run'`,
        [w.tenant],
      );
      // Hold the month's write key, queue a run, wait until the engine is
      // blocked on it (it has finished reading the lines), change the line, release.
      const client = await w.pool.connect();
      try {
        await client.query('begin');
        await client.query(
          `select pg_advisory_xact_lock(hashtextextended($1::text, 0))`,
          [payrollRunAdvisoryKey(w.tenant, w.month)],
        );
        const started = await startRun(w);
        expect(started.statusCode).toBe(202);
        const deadline = Date.now() + 30_000;
        for (;;) {
          const waiting = await w.pool.query(
            `select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted`,
          );
          if (waiting.rows[0].n > 0) break;
          if (Date.now() > deadline)
            throw new Error('the run never reached its write step');
          await new Promise((r) => setTimeout(r, 100));
        }
        await client.query(
          `update public.payroll_off_cycle_lines set amount = 4000 where tenant_id = $1 and label = 'Edited mid-run'`,
          [w.tenant],
        );
        await client.query('commit');
        const done = await awaitRun(w, started.body['id'] as string);
        expect(done.status).toBe('failed');
        expect(done.errorMessage ?? '').toMatch(/changed/i);
      } finally {
        await client.query('rollback').catch(() => undefined);
        client.release();
      }
      expect(await payslipOf(w, 'edit')).toEqual(before); // nothing replaced
      expect((await linesOf(w, 'edit'))[0]).toMatchObject({
        amount: '4000.00',
        status: 'staged',
      });
      expect(await membershipOf(w, 'edit')).toBeTruthy();
    },
  );
  maybeIt(
    'row 13 (end): once every extra is in the run or cancelled, the lock succeeds',
    async () => {
      const left = await w.pool.query(
        `select id from public.payroll_off_cycle_lines where tenant_id = $1 and status = 'staged'`,
        [w.tenant],
      );
      for (const r of left.rows) {
        const del = await w.app.inject({
          method: 'DELETE',
          url: `/api/v1/payroll/off-cycle-lines/${r.id}`,
          headers: w.ownerHeaders(),
        });
        expect(del.statusCode).toBe(204);
      }
      const run = await runMonth(w);
      expect(run.status).toBe('completed');
      expect((await status()).stagedExtras.count).toBe(0);
      await approveAndLock(w, run.id);
      expect((await status()).locked).toBe(true);
    },
  );
});
