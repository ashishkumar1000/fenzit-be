import { ErrorCode } from '../common/enums/error-code.enum';
import { PayrollOffCycleUpdateService } from './offcycle-update.service';
import {
  LINE_ID,
  MEMBER_A,
  MEMBER_B,
  adminUser,
  buildWorld,
  errorOf,
  lineRow,
  type WorldOpts,
} from './offcycle-test-builder';

/**
 * Editing a staged extra payment (28-9): every add rule re-runs, a re-target
 * goes only to the current salary month, a run in progress refuses the edit,
 * and the stored row comes from the locked fresh read.
 */
describe('PayrollOffCycleUpdateService — edit (28-9)', () => {
  function build(opts: WorldOpts = {}) {
    const w = buildWorld(opts);
    return {
      ...w,
      service: new PayrollOffCycleUpdateService(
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

  it('re-targets a staged line to the current salary month, keying both months', async () => {
    const t = build({
      line: { data: lineRow({ month: '2026-10' }), error: null },
      freshStatus: 'staged',
      salaryMonth: '2026-11',
    });
    const view = await t.service.update(adminUser, LINE_ID, {
      month: '2026-11',
    });
    expect(view.month).toBe('2026-11');
    const keyCalls = t.txQueries.filter((c) =>
      String(c[0]).includes('pg_advisory_xact_lock'),
    );
    expect(keyCalls).toHaveLength(2);
    expect(String(keyCalls[0][1]?.[0])).toContain(':2026-10');
    expect(String(keyCalls[1][1]?.[0])).toContain(':2026-11');
    expect(t.rpcCalls[0][1]['p_action']).toBe('payroll.offcycle_updated');
    const update = t.txQueries.find((c) =>
      String(c[0]).startsWith('update public.payroll_off_cycle_lines'),
    );
    expect(update?.[1]?.[1]).toBe(MEMBER_A);
    expect(update?.[1]?.[2]).toBe('2026-11');
  });

  it('refuses a re-target to a month that is not the salary month', async () => {
    const t = build({
      line: { data: lineRow({ month: '2026-10' }), error: null },
      salaryMonth: '2026-10',
    });
    const { status, body } = await errorOf(() =>
      t.service.update(adminUser, LINE_ID, { month: '2026-12' }),
    );
    expect(status).toBe(409);
    expect(body['error_code']).toBe(ErrorCode.PAYROLL_NOT_SALARY_MONTH);
  });

  it('a locked target answers "locked" before the salary-month rule', async () => {
    const t = build({
      line: { data: lineRow({ month: '2026-10' }), error: null },
      factsLockedMonths: ['2026-12'],
    });
    const { status, body } = await errorOf(() =>
      t.service.update(adminUser, LINE_ID, { month: '2026-12' }),
    );
    expect(status).toBe(409);
    expect(body['error_code']).toBe(ErrorCode.PAYROLL_MONTH_LOCKED);
    expect(String(body['message'])).toBe('December 2026 is locked.');
  });

  it('an applied line answers 422 naming the salary month, before any write', async () => {
    const t = build({
      line: {
        data: lineRow({ status: 'applied', month: '2026-10' }),
        error: null,
      },
      salaryMonth: '2026-11',
    });
    const { status, body } = await errorOf(() =>
      t.service.update(adminUser, LINE_ID, { month: '2026-11' }),
    );
    expect(status).toBe(422);
    expect(String(body['message'])).toBe(
      'This payment is already on the October 2026 payslips. To fix it, add a new line in November 2026.',
    );
    expect(t.txQueries).toEqual([]);
  });

  it('a line flipped to applied between the read and the tx answers 422', async () => {
    const t = build({
      line: { data: lineRow({ month: '2026-10' }), error: null },
      freshStatus: 'applied',
      salaryMonth: '2026-11',
    });
    const { status, body } = await errorOf(() =>
      t.service.update(adminUser, LINE_ID, { month: '2026-11' }),
    );
    expect(status).toBe(422);
    expect(String(body['message'])).toContain('already on the');
  });

  it('a line of another company answers 404 with the plain copy', async () => {
    const t = build({ line: { data: null, error: null } });
    const { status, body } = await errorOf(() =>
      t.service.update(adminUser, LINE_ID, { month: '2026-10' }),
    );
    expect(status).toBe(404);
    expect(String(body['message'])).toBe('This extra payment no longer exists');
  });

  it('a concurrent re-target answers 409 OFFCYCLE_LINE_CHANGED', async () => {
    const t = build({
      line: { data: lineRow({ month: '2026-10' }), error: null },
      freshStatus: 'staged',
      freshMonth: '2026-11',
      salaryMonth: '2026-10',
    });
    const { status, body } = await errorOf(() =>
      t.service.update(adminUser, LINE_ID, { label: 'Renamed' }),
    );
    expect(status).toBe(409);
    expect(body['error_code']).toBe(ErrorCode.OFFCYCLE_LINE_CHANGED);
    expect(
      t.txQueries.some((c) =>
        String(c[0]).startsWith('update public.payroll_off_cycle_lines'),
      ),
    ).toBe(false);
  });

  it.each(['2026-10', '2026-11'])(
    'refuses while a run for %s (a month the edit touches) is queued or running',
    async (runMonth) => {
      const t = build({
        line: { data: lineRow({ month: '2026-10' }), error: null },
        freshStatus: 'staged',
        salaryMonth: '2026-11',
        runRows: [{ id: 'run-1' }],
        runMonths: [runMonth],
      });
      const { status, body } = await errorOf(() =>
        t.service.update(adminUser, LINE_ID, { month: '2026-11' }),
      );
      expect(status).toBe(409);
      expect(body['error_code']).toBe(ErrorCode.PAYROLL_RUN_IN_PROGRESS);
      expect(
        t.txQueries.some((c) =>
          String(c[0]).startsWith('update public.payroll_off_cycle_lines'),
        ),
      ).toBe(false);
    },
  );

  it('a run in a month the edit does not touch does not block it', async () => {
    const t = build({
      line: { data: lineRow({ month: '2026-10' }), error: null },
      freshStatus: 'staged',
      salaryMonth: '2026-11',
      runRows: [{ id: 'run-1' }],
      runMonths: ['2026-12'],
    });
    await expect(
      t.service.update(adminUser, LINE_ID, { month: '2026-11' }),
    ).resolves.toMatchObject({ month: '2026-11' });
  });

  it('a lock committed after the facts read refuses the in-place edit', async () => {
    const t = build({
      line: { data: lineRow({ month: '2026-10' }), error: null },
      freshStatus: 'staged',
      lockRows: [{ month: '2026-10' }],
    });
    const { status, body } = await errorOf(() =>
      t.service.update(adminUser, LINE_ID, { label: 'Renamed' }),
    );
    expect(status).toBe(409);
    expect(body['error_code']).toBe(ErrorCode.PAYROLL_MONTH_LOCKED);
    expect(String(body['message'])).toBe('October 2026 is locked.');
    expect(
      t.txQueries.some((c) =>
        String(c[0]).startsWith('update public.payroll_off_cycle_lines'),
      ),
    ).toBe(false);
  });

  it('moves the line to another employee — the bound employee changes', async () => {
    const t = build({
      line: { data: lineRow({ month: '2026-10' }), error: null },
      freshStatus: 'staged',
      insertRows: [lineRow({ membership_id: MEMBER_B })],
    });
    await t.service.update(adminUser, LINE_ID, { membershipId: MEMBER_B });
    const update = t.txQueries.find((c) =>
      String(c[0]).startsWith('update public.payroll_off_cycle_lines'),
    );
    expect(update?.[1]?.[1]).toBe(MEMBER_B);
    expect(update?.[1]?.[2]).toBe('2026-10');
  });

  it('a concurrent change of the employee answers 409 OFFCYCLE_LINE_CHANGED', async () => {
    const t = build({
      line: { data: lineRow({ month: '2026-10' }), error: null },
      freshStatus: 'staged',
      freshMembership: MEMBER_B,
    });
    const { status, body } = await errorOf(() =>
      t.service.update(adminUser, LINE_ID, { label: 'Renamed' }),
    );
    expect(status).toBe(409);
    expect(body['error_code']).toBe(ErrorCode.OFFCYCLE_LINE_CHANGED);
  });

  it('a foreign membershipId answers "not an active employee", never 404', async () => {
    const t = build({
      line: { data: lineRow({ month: '2026-10' }), error: null },
      member: { data: null, error: null },
    });
    const { status, body } = await errorOf(() =>
      t.service.update(adminUser, LINE_ID, { membershipId: MEMBER_B }),
    );
    expect(status).toBe(422);
    expect(String(body['message'])).toBe(
      'This person is not an active employee.',
    );
  });

  it('a locked source month is never re-checked (the orphan remedy)', async () => {
    const t = build({
      ...tinySalary,
      line: {
        data: lineRow({ amount: '5000.00', month: '2026-10' }),
        error: null,
      },
      freshStatus: 'staged',
      freshAmount: '5000.00',
      recoveryPaise: 20_000,
      recoveryCount: 1,
      lockRows: [{ month: '2026-10' }],
      salaryMonth: '2026-11',
    });
    await expect(
      t.service.update(adminUser, LINE_ID, { month: '2026-11' }),
    ).resolves.toMatchObject({ month: '2026-11' });
    expect(
      t.txQueries.some((c) => String(c[0]).includes('positive_paise')),
    ).toBe(false);
  });

  it('refuses lowering an earning that would push recoveries over pay', async () => {
    const t = build({
      ...tinySalary,
      line: { data: lineRow({ amount: '50.00' }), error: null },
      freshStatus: 'staged',
      freshAmount: '50.00',
      recoveryPaise: 12_000,
      recoveryCount: 1,
    });
    const { status, body } = await errorOf(() =>
      t.service.update(adminUser, LINE_ID, { amount: 10 }),
    );
    expect(status).toBe(422);
    expect(body['error_code']).toBe(ErrorCode.RECOVERY_MORE_THAN_PAY);
    expect(
      t.txQueries.some((c) =>
        String(c[0]).startsWith('update public.payroll_off_cycle_lines'),
      ),
    ).toBe(false);
  });

  it('refuses moving a positive earning away when the source recoveries no longer fit', async () => {
    const t = build({
      ...tinySalary,
      line: { data: lineRow({ amount: '5000.00' }), error: null },
      freshStatus: 'staged',
      freshAmount: '5000.00',
      recoveryPaise: 20_000,
      recoveryCount: 1,
      salaryMonth: '2026-11',
    });
    const { status, body } = await errorOf(() =>
      t.service.update(adminUser, LINE_ID, {
        membershipId: MEMBER_B,
        month: '2026-11',
      }),
    );
    expect(status).toBe(422);
    expect(body['error_code']).toBe(ErrorCode.RECOVERY_MORE_THAN_PAY);
  });

  it('a label-only edit of a concurrently-flipped unacknowledged recovery is refused', async () => {
    const t = build({
      line: { data: lineRow({ amount: '50.00' }), error: null },
      freshStatus: 'staged',
      freshAmount: '-1200.00',
      freshAcknowledged: false,
      freshTag: 'wage',
    });
    const { status, body } = await errorOf(() =>
      t.service.update(adminUser, LINE_ID, { label: 'Renamed' }),
    );
    expect(status).toBe(422);
    expect(String(body['message'])).toBe(
      'To recover money, confirm that the company takes responsibility for this deduction.',
    );
    expect(
      t.txQueries.some((c) =>
        String(c[0]).startsWith('update public.payroll_off_cycle_lines'),
      ),
    ).toBe(false);
  });

  it('a label-only edit of a concurrently-flipped acknowledged recovery stores the fresh amount', async () => {
    const t = build({
      line: { data: lineRow({ amount: '50.00' }), error: null },
      freshStatus: 'staged',
      freshAmount: '-1200.00',
      freshAcknowledged: true,
      freshTag: 'wage',
      insertRows: [lineRow({ amount: '-1200.00', label: 'Renamed' })],
    });
    await t.service.update(adminUser, LINE_ID, { label: 'Renamed' });
    const update = t.txQueries.find((c) =>
      String(c[0]).startsWith('update public.payroll_off_cycle_lines'),
    );
    expect(update?.[1]?.[3]).toBe('Renamed');
    expect(update?.[1]?.[4]).toBe('-1200.00');
    expect(update?.[1]?.[5]).toBe('bonus'); // a recovery is never wage
    expect(update?.[1]?.[6]).toBe(true);
  });

  it('a recovery edited up to an earning keeps the bonus tag', async () => {
    const t = build({
      line: { data: lineRow({ amount: '-1200.00' }), error: null },
      freshStatus: 'staged',
      freshAmount: '-1200.00',
      freshTag: 'bonus',
      insertRows: [lineRow({ amount: '5000.00', label: 'Now an earning' })],
    });
    await t.service.update(adminUser, LINE_ID, { amount: 5000 });
    const update = t.txQueries.find((c) =>
      String(c[0]).startsWith('update public.payroll_off_cycle_lines'),
    );
    expect(update?.[1]?.[5]).toBe('bonus');
    expect(update?.[1]?.[6]).toBe(false);
  });

  it('refuses an edit that turns the amount negative without the acknowledgment', async () => {
    const t = build({ line: { data: lineRow(), error: null } });
    const { status, body } = await errorOf(() =>
      t.service.update(adminUser, LINE_ID, { amount: -100 }),
    );
    expect(status).toBe(422);
    expect(String(body['message'])).toBe(
      'To recover money, confirm that the company takes responsibility for this deduction.',
    );
    expect(t.txQueries).toEqual([]);
  });

  it('an edit that keeps a recovery negative without resending the amount does not re-ask', async () => {
    const t = build({
      line: { data: lineRow({ amount: '-1200.00' }), error: null },
      freshStatus: 'staged',
      freshAmount: '-1200.00',
      freshAcknowledged: true,
      insertRows: [lineRow({ amount: '-1200.00', label: 'Renamed' })],
    });
    await expect(
      t.service.update(adminUser, LINE_ID, { label: 'Renamed' }),
    ).resolves.toMatchObject({ amount: -1200 });
    const update = t.txQueries.find((c) =>
      String(c[0]).startsWith('update public.payroll_off_cycle_lines'),
    );
    expect(update?.[1]?.[6]).toBe(true);
  });

  it('a full-row resend of the same recovery amount does not re-ask either', async () => {
    const t = build({
      line: { data: lineRow({ amount: '-1200.00' }), error: null },
      freshStatus: 'staged',
      freshAmount: '-1200.00',
      freshAcknowledged: true,
      insertRows: [lineRow({ amount: '-1200.00' })],
    });
    await expect(
      t.service.update(adminUser, LINE_ID, { amount: -1200, label: 'Renamed' }),
    ).resolves.toMatchObject({ amount: -1200 });
  });

  it('refuses an edit to zero', async () => {
    const t = build({ line: { data: lineRow(), error: null } });
    const { status, body } = await errorOf(() =>
      t.service.update(adminUser, LINE_ID, { amount: 0 }),
    );
    expect(status).toBe(422);
    expect(String(body['message'])).toContain('cannot be ₹0');
  });

  it('an edit keeps the line’s repeat group and refreshes its summary', async () => {
    const group = '44444444-4444-4444-8444-444444444444';
    const t = build({
      line: { data: lineRow({ repeat_group_id: group }), error: null },
      freshStatus: 'staged',
      freshRepeatGroupId: group,
      insertRows: [lineRow({ repeat_group_id: group, label: 'Renamed' })],
      summaryRows: [
        {
          group_id: group,
          last_month: '2027-05',
          staged_left: 5,
          next_staged_month: '2026-11',
        },
      ],
    });
    const view = await t.service.update(adminUser, LINE_ID, {
      label: 'Renamed',
    });
    expect(view.repeatGroupId).toBe(group);
    expect(view.repeatSummary).toEqual({
      lastMonth: '2027-05',
      stagedLeft: 5,
      nextStagedMonth: '2026-11',
    });
  });

  it('a twin reason in another letter case answers 409 with the plain copy', async () => {
    const t = build({
      line: { data: lineRow(), error: null },
      freshStatus: 'staged',
      insertReject: { code: '23505', message: 'unique' },
    });
    const { status, body } = await errorOf(() =>
      t.service.update(adminUser, LINE_ID, { label: ' diwali bonus ' }),
    );
    expect(status).toBe(409);
    expect(body['error_code']).toBe(ErrorCode.DUPLICATE_RESOURCE);
    expect(String(body['message'])).toBe(
      'Asha Kumar already has an extra payment called "diwali bonus" for October 2026',
    );
  });
});
