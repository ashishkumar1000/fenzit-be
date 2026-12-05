import { PayrollOffCycleService } from './payroll-offcycle.service';
import { ErrorCode } from '../common/enums/error-code.enum';
import {
  MEMBER_A,
  MEMBER_B,
  LINE_ID,
  TENANT,
  adminUser,
  buildWorld,
  createDto,
  errorOf,
  lineRow,
  memberRow,
  type WorldOpts,
} from './offcycle-test-builder';

/**
 * The off-cycle staging surface (23-9; salary-month rule 28-7): the
 * zero/negative+acknowledgment rules, the salary-month gate, the
 * active-employee + effective-structure gate, the recovery limit, and the
 * list read. Every refusal must leave zero rows written and zero audit
 * entries. Edits and cancels live in their own specs (28-9).
 */

describe('PayrollOffCycleService — staging (23-9)', () => {
  function build(opts: WorldOpts = {}) {
    const w = buildWorld(opts);
    return {
      ...w,
      service: new PayrollOffCycleService(
        w.supabaseClientFactory,
        w.pg,
        w.monthStatus,
      ),
    };
  }

  const tinySalary = {
    structureRows: [
      {
        effective_from: '2026-09-01',
        lines: [{ componentId: 'basic', amount: '100.00' }],
      },
    ],
  };
  it('stages a positive line: insert carries the trimmed label, the default tag, acknowledged=false, and audits', async () => {
    const t = build();
    const view = await t.service.create(adminUser, createDto());
    expect(view).toMatchObject({
      membershipId: MEMBER_A,
      month: '2026-10',
      label: 'Festival bonus',
      amount: 5000,
      tag: 'bonus',
      status: 'staged',
      employeeName: 'Asha Kumar',
    });
    const insert = t.txQueries.find((c) =>
      String(c[0]).startsWith('insert into public.payroll_off_cycle_lines'),
    );
    expect(String(insert?.[1]?.[3])).toBe('Festival bonus'); // btrim applied in SQL
    expect(insert?.[1]?.[4]).toBe('5000.00');
    expect(insert?.[1]?.[5]).toBe('bonus'); // the default tag
    expect(insert?.[1]?.[6]).toBe(false); // positive line never acknowledged
    expect(t.rpc).toHaveBeenCalledTimes(1);
    expect(t.rpcCalls[0][1]['p_action']).toBe('payroll.offcycle_staged');
  });

  it('a created line for an active employee carries no run skip reason', async () => {
    const t = build();
    const view = await t.service.create(adminUser, createDto());
    expect(view.runSkipReason).toBeNull();
  });

  it('a created line for an employee with no joining date carries the sentence', async () => {
    const t = build({
      member: { data: { ...memberRow, join_date: null }, error: null },
    });
    const view = await t.service.create(adminUser, createDto());
    expect(view.runSkipReason).toBe(
      'Asha Kumar has no joining date. Add it on their profile.',
    );
  });

  it('refuses zero with plain English, writing nothing and auditing nothing', async () => {
    const t = build();
    const { status, body } = await errorOf(() =>
      t.service.create(adminUser, createDto({ amount: 0 })),
    );
    expect(status).toBe(422);
    expect(String(body['message'])).toBe(
      'An extra payment cannot be ₹0. Use a positive amount to pay, or a negative amount to recover.',
    );
    expect(t.txQueries.some((c) => String(c[0]).startsWith('insert'))).toBe(
      false,
    );
    expect(t.rpc).not.toHaveBeenCalled();
  });

  it('refuses an unacknowledged negative — the liability acknowledgment is enforced server-side', async () => {
    const t = build();
    const { status, body } = await errorOf(() =>
      t.service.create(adminUser, createDto({ amount: -1200 })),
    );
    expect(status).toBe(422);
    expect(String(body['message'])).toBe(
      'To recover money, confirm that the company takes responsibility for this deduction.',
    );
    expect(t.rpc).not.toHaveBeenCalled();
  });

  it('accepts a negative recovery WITH the acknowledgment — acknowledged persists', async () => {
    const t = build({
      insertRows: [lineRow({ label: 'Advance clawback', amount: '-1200.00' })],
    });
    const view = await t.service.create(
      adminUser,
      createDto({
        amount: -1200,
        acknowledged: true,
        label: 'Advance clawback',
      }),
    );
    expect(view.amount).toBe(-1200);
    const insert = t.txQueries.find((c) =>
      String(c[0]).startsWith('insert into public.payroll_off_cycle_lines'),
    );
    expect(insert?.[1]?.[6]).toBe(true);
  });

  it('refuses a whitespace-only label in plain English (the DDL btrim check would 500)', async () => {
    const t = build();
    const { status, body } = await errorOf(() =>
      t.service.create(adminUser, createDto({ label: '   ' })),
    );
    expect(status).toBe(422);
    expect(String(body['message'])).toContain('label is required');
    expect(t.rpc).not.toHaveBeenCalled();
  });

  it('refuses any month except the salary month — before it and after it', async () => {
    for (const month of ['2026-08', '2026-12']) {
      const t = build({ salaryMonth: '2026-10' });
      const { status, body } = await errorOf(() =>
        t.service.create(adminUser, createDto({ month })),
      );
      expect(status).toBe(409);
      expect(body['error_code']).toBe(ErrorCode.PAYROLL_NOT_SALARY_MONTH);
      expect(String(body['message'])).toBe(
        'Extra payments can only be added to October 2026',
      );
      expect(t.txQueries.some((c) => String(c[0]).startsWith('insert'))).toBe(
        false,
      );
    }
  });

  it('refuses a membership that is not an active employee', async () => {
    const t = build({ member: { data: null, error: null } });
    const { status, body } = await errorOf(() =>
      t.service.create(adminUser, createDto({ membershipId: MEMBER_B })),
    );
    expect(status).toBe(422);
    expect(String(body['message'])).toContain('active employee');
    expect(t.rpc).not.toHaveBeenCalled();
  });

  it('refuses an employee with no effective structure for the month', async () => {
    const t = build({ structure: { data: [], error: null } });
    const { status, body } = await errorOf(() =>
      t.service.create(adminUser, createDto()),
    );
    expect(status).toBe(422);
    expect(String(body['message'])).toContain(
      'has no salary set up for October 2026',
    );
    expect(t.rpc).not.toHaveBeenCalled();
  });

  it('refuses a locked month with 409 PAYROLL_MONTH_LOCKED — checked INSIDE the advisory tx', async () => {
    const t = build({ lockRows: [{ month: '2026-10' }] });
    const { status, body } = await errorOf(() =>
      t.service.create(adminUser, createDto()),
    );
    expect(status).toBe(409);
    expect(body['error_code']).toBe(ErrorCode.PAYROLL_MONTH_LOCKED);
    expect(t.txQueries.some((c) => String(c[0]).startsWith('insert'))).toBe(
      false,
    );
    expect(t.rpc).not.toHaveBeenCalled();
  });

  it('holds the month advisory key EXCLUSIVELY before the lock re-check and the insert', async () => {
    const t = build();
    await t.service.create(adminUser, createDto());
    const sqls = t.txQueries.map((c) => String(c[0]));
    expect(
      sqls.findIndex((s) => s.includes('pg_advisory_xact_lock')),
    ).toBeLessThan(sqls.findIndex((s) => s.includes('payroll_month_locks')));
    expect(
      sqls.findIndex((s) => s.includes('payroll_month_locks')),
    ).toBeLessThan(sqls.findIndex((s) => s.startsWith('insert')));
  });

  it('answers 409 DUPLICATE_RESOURCE on the (employee, month, label) unique race', async () => {
    const t = build({ insertReject: { code: '23505', message: 'unique' } });
    const { status, body } = await errorOf(() =>
      t.service.create(adminUser, createDto({ label: ' diwali bonus ' })),
    );
    expect(status).toBe(409);
    expect(body['error_code']).toBe(ErrorCode.DUPLICATE_RESOURCE);
    // The copy the console renders verbatim: the name, the trimmed label and
    // the month in words — never the old "off-cycle line" wording.
    expect(body['message']).toBe(
      'Asha Kumar already has an extra payment called "diwali bonus" for October 2026',
    );
  });

  it('refuses NaN and Infinity — IsNumber alone lets them through', async () => {
    const t = build();
    for (const amount of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const { status, body } = await errorOf(() =>
        t.service.create(adminUser, createDto({ amount })),
      );
      expect(status).toBe(422);
      expect(String(body['message'])).toContain('real number');
    }
    expect(t.rpc).not.toHaveBeenCalled();
  });

  it('refuses an amount past numeric(18,2) with a 422, not a database 500', async () => {
    const t = build();
    const { status, body } = await errorOf(() =>
      t.service.create(adminUser, createDto({ amount: 1e17 })),
    );
    expect(status).toBe(422);
    expect(String(body['message'])).toContain('too large');
    expect(t.rpc).not.toHaveBeenCalled();
  });

  describe('recovery rules (28-8)', () => {
    it('refuses a recovery bigger than the month’s pay and writes nothing', async () => {
      const t = build(tinySalary);
      const { status, body } = await errorOf(() =>
        t.service.create(
          adminUser,
          createDto({ amount: -101, acknowledged: true }),
        ),
      );
      expect(status).toBe(422);
      expect(body['error_code']).toBe(ErrorCode.RECOVERY_MORE_THAN_PAY);
      expect(t.txQueries.some((c) => String(c[0]).startsWith('insert'))).toBe(
        false,
      );
      expect(t.rpc).not.toHaveBeenCalled();
    });

    it('accepts a recovery exactly at the month’s pay', async () => {
      const t = build({
        ...tinySalary,
        insertRows: [lineRow({ amount: '-100.00' })],
      });
      await expect(
        t.service.create(
          adminUser,
          createDto({ amount: -100, acknowledged: true }),
        ),
      ).resolves.toMatchObject({ amount: -100 });
    });

    it('a forged wage tag on a recovery is stored and audited as bonus', async () => {
      const t = build({
        insertRows: [lineRow({ amount: '-1200.00', tag: 'bonus' })],
      });
      await t.service.create(
        adminUser,
        createDto({ amount: -1200, acknowledged: true, tag: 'wage' }),
      );
      const insert = t.txQueries.find((c) =>
        String(c[0]).startsWith('insert into public.payroll_off_cycle_lines'),
      );
      expect(insert?.[1]?.[5]).toBe('bonus');
      const details = t.rpcCalls[0][1]['p_details'] as Record<string, unknown>;
      expect(details['tag']).toBe('bonus');
    });

    it('a positive add is never refused by recoveries that already exceed pay', async () => {
      const t = build({
        ...tinySalary,
        recoveryPaise: 2_000_000,
        recoveryCount: 1,
      });
      await expect(
        t.service.create(adminUser, createDto({ amount: 50 })),
      ).resolves.toMatchObject({ amount: 5000 });
      expect(
        t.txQueries.some((c) => String(c[0]).includes('positive_paise')),
      ).toBe(false);
    });
  });

  describe('the salary-month and run gates (28-7)', () => {
    it.each(['queued', 'running'])(
      'refuses an add while a %s run for the month exists — and writes nothing',
      async () => {
        const t = build({ runRows: [{ id: 'run-1' }] });
        const { status, body } = await errorOf(() =>
          t.service.create(adminUser, createDto()),
        );
        expect(status).toBe(409);
        expect(body['error_code']).toBe(ErrorCode.PAYROLL_RUN_IN_PROGRESS);
        expect(String(body['message'])).toContain(
          'Payroll is running for October 2026',
        );
        // The predicate, not just "some run query ran": a completed run must
        // never block, and a queued one must.
        const runRead = t.txQueries.find((c) =>
          String(c[0]).includes('from public.payroll_runs'),
        );
        expect(String(runRead?.[0])).toContain(
          "status in ('queued', 'running')",
        );
        expect(runRead?.[1]).toEqual([TENANT, '2026-10']);
        expect(t.txQueries.some((c) => String(c[0]).startsWith('insert'))).toBe(
          false,
        );
        expect(t.rpc).not.toHaveBeenCalled();
      },
    );

    it('a completed run does not block the add', async () => {
      const t = build({ runRows: [] });
      await expect(
        t.service.create(adminUser, createDto()),
      ).resolves.toMatchObject({ label: 'Festival bonus' });
    });

    it('takes the month advisory key before reading payroll_runs, then inserts', async () => {
      const t = build();
      await t.service.create(adminUser, createDto());
      const sqls = t.txQueries.map((c) => String(c[0]));
      const keyAt = sqls.findIndex((s) => s.includes('pg_advisory_xact_lock'));
      const runsAt = sqls.findIndex((s) =>
        s.includes('from public.payroll_runs'),
      );
      const insertAt = sqls.findIndex((s) => s.startsWith('insert'));
      expect(keyAt).toBeLessThan(runsAt);
      expect(runsAt).toBeLessThan(insertAt);
    });

    it('a locked month answers "locked" before "not the salary month"', async () => {
      const t = build({
        salaryMonth: '2026-10',
        factsLockedMonths: ['2026-09'],
      });
      const { status, body } = await errorOf(() =>
        t.service.create(adminUser, createDto({ month: '2026-09' })),
      );
      expect(status).toBe(409);
      expect(body['error_code']).toBe(ErrorCode.PAYROLL_MONTH_LOCKED);
      expect(String(body['message'])).toBe('September 2026 is locked.');
    });
  });

  describe('the employee gate names the person (28-7)', () => {
    it.each([
      ['invited', 'employee'],
      ['invited', 'company_admin'],
      ['removed', 'employee'],
    ])('refuses a %s %s membership by name', async (status, role) => {
      const t = build({
        member: { data: { ...memberRow, status, role }, error: null },
      });
      const { status: httpStatus, body } = await errorOf(() =>
        t.service.create(adminUser, createDto()),
      );
      expect(httpStatus).toBe(422);
      expect(String(body['message'])).toBe(
        'Asha Kumar is not an active employee.',
      );
      expect(t.txQueries.some((c) => String(c[0]).startsWith('insert'))).toBe(
        false,
      );
    });

    it('an id outside the company gets the generic sentence, never a name or a 404', async () => {
      const t = build({ member: { data: null, error: null } });
      const { status, body } = await errorOf(() =>
        t.service.create(adminUser, createDto({ membershipId: MEMBER_B })),
      );
      expect(status).toBe(422);
      expect(String(body['message'])).toBe(
        'This person is not an active employee.',
      );
    });

    it('an unnamed employee still reads plainly in the refusal', async () => {
      const t = build({
        member: {
          data: { ...memberRow, status: 'invited', users: null },
          error: null,
        },
      });
      const { body } = await errorOf(() =>
        t.service.create(adminUser, createDto()),
      );
      expect(String(body['message'])).toBe(
        'This employee is not an active employee.',
      );
    });
  });

  it('the tenant-scope filter is present on every list read (cross-tenant isolation)', async () => {
    const t = build({
      list: { data: [lineRow()], error: null },
      member: { data: [memberRow], error: null },
    });
    await t.service.list(adminUser, undefined);
    expect(t.eqCalls).toContainEqual(['tenant_id', TENANT]);
  });

  it('lists lines with joined employee names, newest first', async () => {
    const t = build({
      list: {
        data: [lineRow(), lineRow({ id: LINE_ID, membership_id: MEMBER_B })],
        error: null,
      },
      member: {
        data: [memberRow, { ...memberRow, id: MEMBER_B, user_id: 'user-2' }],
        error: null,
      },
    });
    const rows = await t.service.list(adminUser, '2026-10');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      status: 'staged',
      employeeName: 'Asha Kumar',
    });
  });

  describe('the list read (28-7)', () => {
    it('filters by one employee and carries the new view fields', async () => {
      const t = build({
        list: { data: [lineRow()], error: null },
        member: { data: [memberRow], error: null },
      });
      const rows = await t.service.list(adminUser, '2026-12', MEMBER_A);
      expect(t.eqCalls).toContainEqual(['membership_id', MEMBER_A]);
      expect(rows[0]).toMatchObject({
        employeeUserId: 'user-1',
        acknowledged: false,
        updatedAt: '2026-11-18T10:00:00.000Z',
      });
    });

    it('a month read is uncapped — only the all-months read keeps the 200 cap', async () => {
      const monthly = build({ list: { data: [], error: null } });
      await monthly.service.list(adminUser, '2026-12');
      expect(monthly.limitCalls).not.toContain(200);

      const all = build({ list: { data: [], error: null } });
      await all.service.list(adminUser);
      expect(all.limitCalls).toContain(200);
    });

    it('another company’s membership id reads as an empty list, never their rows', async () => {
      const t = build({
        list: { data: [], error: null },
        member: { data: [], error: null },
      });
      await expect(
        t.service.list(adminUser, undefined, MEMBER_B),
      ).resolves.toEqual([]);
      expect(t.eqCalls).toContainEqual(['tenant_id', TENANT]);
      expect(t.eqCalls).toContainEqual(['membership_id', MEMBER_B]);
    });

    it('carries the repeat group and its summary on a grouped line', async () => {
      const group = '44444444-4444-4444-8444-444444444444';
      const t = build({
        list: {
          data: [lineRow({ repeat_group_id: group })],
          error: null,
        },
        member: { data: [memberRow], error: null },
        summaryRows: [
          {
            group_id: group,
            last_month: '2027-05',
            staged_left: 6,
            next_staged_month: '2026-12',
          },
        ],
      });
      const rows = await t.service.list(adminUser, '2026-12');
      expect(rows[0].repeatGroupId).toBe(group);
      expect(rows[0].repeatSummary).toEqual({
        lastMonth: '2027-05',
        stagedLeft: 6,
        nextStagedMonth: '2026-12',
      });
      expect(
        t.txQueries.some((c) => String(c[0]).includes('repeat_group_id = any')),
      ).toBe(true);
    });

    it('flags a staged month that starts after the employee exit date', async () => {
      const t = build({
        list: { data: [lineRow({ month: '2027-01' })], error: null },
        member: {
          data: [{ ...memberRow, exit_date: '2026-12-15' }],
          error: null,
        },
      });
      const rows = await t.service.list(adminUser, '2027-01');
      expect(rows[0].employeeLeftOn).toBe('2026-12-15');
    });

    it('an active employee with a join date carries no run skip reason', async () => {
      const t = build({
        list: { data: [lineRow()], error: null },
        member: { data: [memberRow], error: null },
      });
      const rows = await t.service.list(adminUser, '2026-10');
      expect(rows[0].runSkipReason).toBeNull();
    });

    it('a staged line for an employee with no joining date says so', async () => {
      const t = build({
        list: { data: [lineRow()], error: null },
        member: { data: [{ ...memberRow, join_date: null }], error: null },
      });
      const rows = await t.service.list(adminUser, '2026-10');
      expect(rows[0].runSkipReason).toBe(
        'Asha Kumar has no joining date. Add it on their profile.',
      );
    });

    it('an applied line never carries a skip reason, even with no joining date', async () => {
      const t = build({
        list: { data: [lineRow({ status: 'applied' })], error: null },
        member: { data: [{ ...memberRow, join_date: null }], error: null },
      });
      const rows = await t.service.list(adminUser, '2026-10');
      expect(rows[0].runSkipReason).toBeNull();
    });

    it('an Applied recovery carries what its payslip deducted', async () => {
      const t = build({
        list: {
          data: [lineRow({ status: 'applied', amount: '-5000.00' })],
          error: null,
        },
        member: { data: [memberRow], error: null },
        payslips: {
          data: [
            {
              membership_id: MEMBER_A,
              salary_period: '2026-10',
              deduction_lines: [
                {
                  source: `offcycle-recovery:${LINE_ID}:Canteen`,
                  amount: '4200.00',
                },
              ],
              extras_note: {
                recoveredThisMonth: '4200.00',
                carriedToNextRun: '0.00',
              },
            },
          ],
          error: null,
        },
      });
      const rows = await t.service.list(adminUser, '2026-10');
      expect(rows[0].recoveredAmount).toBe(4200);
    });

    it('a malformed month is refused before any read', async () => {
      const t = build();
      await expect(t.service.list(adminUser, '2026-13')).rejects.toMatchObject({
        status: 422,
      });
      expect(t.limitCalls).toEqual([]);
    });
  });
});
