import { ErrorCode } from '../common/enums/error-code.enum';
import { PayrollOffCycleCancelService } from './offcycle-cancel.service';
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
 * Cancelling a staged extra payment (28-9): unlocked, no run in progress, an
 * earning that strands recoveries refuses with its own copy, and the audit
 * row is written in the same transaction.
 */
describe('PayrollOffCycleCancelService — cancel (28-9)', () => {
  function build(opts: WorldOpts = {}) {
    const w = buildWorld(opts);
    return {
      ...w,
      service: new PayrollOffCycleCancelService(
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

  it('cancels a staged line: key, lock, run check, delete, then one audit row in the tx', async () => {
    const t = build({
      line: { data: lineRow(), error: null },
      freshStatus: 'staged',
    });
    await t.service.remove(adminUser, LINE_ID);
    const sqls = t.txQueries.map((c) => String(c[0]));
    const keyAt = sqls.findIndex((s) => s.includes('pg_advisory_xact_lock'));
    const lockAt = sqls.findIndex((s) => s.includes('payroll_month_locks'));
    const runsAt = sqls.findIndex((s) => s.includes('payroll_runs'));
    const deleteAt = sqls.findIndex((s) =>
      s.startsWith('delete from public.payroll_off_cycle_lines'),
    );
    const auditAt = sqls.findIndex((s) =>
      s.startsWith('insert into public.audit_log'),
    );
    expect(keyAt).toBeLessThan(lockAt);
    expect(lockAt).toBeLessThan(runsAt);
    expect(runsAt).toBeLessThan(deleteAt);
    expect(deleteAt).toBeLessThan(auditAt);
    const keyCall = t.txQueries[keyAt];
    expect(String(keyCall[1]?.[0])).toContain(':2026-10');
    const audit = t.txQueries[auditAt];
    expect(audit[1]?.[2]).toBe('payroll.offcycle_cancelled');
    expect(audit[1]?.[3]).toEqual(['user-1']);
    expect(JSON.parse(String(audit[1]?.[4]))).toEqual({
      id: LINE_ID,
      membershipId: MEMBER_A,
      month: '2026-10',
      label: 'Festival bonus',
      amount: 5000,
      tag: 'bonus',
    });
    // No post-commit write_audit_row call.
    expect(t.rpc).not.toHaveBeenCalled();
  });

  it('an applied line answers 422 naming the salary month, before the tx', async () => {
    const t = build({
      line: {
        data: lineRow({ status: 'applied', month: '2026-10' }),
        error: null,
      },
      salaryMonth: '2026-11',
    });
    const { status, body } = await errorOf(() =>
      t.service.remove(adminUser, LINE_ID),
    );
    expect(status).toBe(422);
    expect(String(body['message'])).toBe(
      'This payment is already on the October 2026 payslips. To fix it, add a new line in November 2026.',
    );
    expect(t.txQueries).toEqual([]);
  });

  it('a line flipped to applied between the read and the tx answers 422, not 404', async () => {
    const t = build({
      line: { data: lineRow(), error: null },
      freshStatus: 'applied',
    });
    const { status, body } = await errorOf(() =>
      t.service.remove(adminUser, LINE_ID),
    );
    expect(status).toBe(422);
    expect(String(body['message'])).toContain('already on the');
  });

  it('a line re-targeted concurrently answers 409 OFFCYCLE_LINE_CHANGED', async () => {
    const t = build({
      line: { data: lineRow({ month: '2026-10' }), error: null },
      freshStatus: 'staged',
      freshMonth: '2026-11',
    });
    const { status, body } = await errorOf(() =>
      t.service.remove(adminUser, LINE_ID),
    );
    expect(status).toBe(409);
    expect(body['error_code']).toBe(ErrorCode.OFFCYCLE_LINE_CHANGED);
    expect(
      t.txQueries.some((c) =>
        String(c[0]).startsWith('delete from public.payroll_off_cycle_lines'),
      ),
    ).toBe(false);
  });

  it('a concurrent change of the employee answers 409 OFFCYCLE_LINE_CHANGED', async () => {
    const t = build({
      line: { data: lineRow({ month: '2026-10' }), error: null },
      freshStatus: 'staged',
      freshMembership: MEMBER_B,
    });
    const { status, body } = await errorOf(() =>
      t.service.remove(adminUser, LINE_ID),
    );
    expect(status).toBe(409);
    expect(body['error_code']).toBe(ErrorCode.OFFCYCLE_LINE_CHANGED);
  });

  it('a locked month refuses the cancel inside the tx', async () => {
    const t = build({
      line: { data: lineRow(), error: null },
      freshStatus: 'staged',
      lockRows: [{ month: '2026-10' }],
    });
    const { status, body } = await errorOf(() =>
      t.service.remove(adminUser, LINE_ID),
    );
    expect(status).toBe(409);
    expect(body['error_code']).toBe(ErrorCode.PAYROLL_MONTH_LOCKED);
    expect(
      t.txQueries.some((c) =>
        String(c[0]).startsWith('delete from public.payroll_off_cycle_lines'),
      ),
    ).toBe(false);
  });

  it('a run in progress refuses the cancel and deletes nothing', async () => {
    const t = build({
      line: { data: lineRow(), error: null },
      freshStatus: 'staged',
      runRows: [{ id: 'run-1' }],
    });
    const { status, body } = await errorOf(() =>
      t.service.remove(adminUser, LINE_ID),
    );
    expect(status).toBe(409);
    expect(body['error_code']).toBe(ErrorCode.PAYROLL_RUN_IN_PROGRESS);
    expect(
      t.txQueries.some((c) =>
        String(c[0]).startsWith('delete from public.payroll_off_cycle_lines'),
      ),
    ).toBe(false);
  });

  it('cancelling an earning that strands recoveries refuses with the removal copy', async () => {
    const t = build({
      ...tinySalary,
      line: { data: lineRow({ amount: '5000.00' }), error: null },
      freshStatus: 'staged',
      freshAmount: '5000.00',
      recoveryPaise: 20_000,
      recoveryCount: 1,
    });
    const { status, body } = await errorOf(() =>
      t.service.remove(adminUser, LINE_ID),
    );
    expect(status).toBe(422);
    expect(body['error_code']).toBe(ErrorCode.RECOVERY_MORE_THAN_PAY);
    expect(String(body['message'])).toBe(
      "Cancelling this would leave Asha Kumar's recoveries bigger than their pay for October 2026. Cancel or reduce a recovery first.",
    );
    expect(
      t.txQueries.some((c) =>
        String(c[0]).startsWith('delete from public.payroll_off_cycle_lines'),
      ),
    ).toBe(false);
  });

  it('cancelling a recovery never runs the recovery check', async () => {
    const t = build({
      line: { data: lineRow({ amount: '-1200.00' }), error: null },
      freshStatus: 'staged',
      freshAmount: '-1200.00',
      recoveryPaise: 20_000,
      recoveryCount: 1,
    });
    await expect(t.service.remove(adminUser, LINE_ID)).resolves.toBeUndefined();
    expect(
      t.txQueries.some((c) => String(c[0]).includes('positive_paise')),
    ).toBe(false);
  });

  it('a line of another company answers 404 with the plain copy', async () => {
    const t = build({ line: { data: null, error: null } });
    const { status, body } = await errorOf(() =>
      t.service.remove(adminUser, LINE_ID),
    );
    expect(status).toBe(404);
    expect(String(body['message'])).toBe('This extra payment no longer exists');
  });

  it('a failed pre-read is a 500 and opens no transaction', async () => {
    const t = build({ line: { data: null, error: { message: 'db down' } } });
    const { status, body } = await errorOf(() =>
      t.service.remove(adminUser, LINE_ID),
    );
    expect(status).toBe(500);
    expect(String(body['message'])).toBe('Failed to cancel the extra payment');
    expect(t.txQueries).toEqual([]);
  });

  it('a line that vanishes before the locked re-read answers 404', async () => {
    const t = build({ line: { data: lineRow(), error: null } });
    const { status, body } = await errorOf(() =>
      t.service.remove(adminUser, LINE_ID),
    );
    expect(status).toBe(404);
    expect(String(body['message'])).toBe('This extra payment no longer exists');
  });

  it('a delete that removes nothing answers 404 and writes no audit', async () => {
    const t = build({
      line: { data: lineRow(), error: null },
      freshStatus: 'staged',
      deleteRows: [],
    });
    const { status, body } = await errorOf(() =>
      t.service.remove(adminUser, LINE_ID),
    );
    expect(status).toBe(404);
    expect(String(body['message'])).toBe('This extra payment no longer exists');
    expect(t.txQueries.some((c) => String(c[0]).includes('audit_log'))).toBe(
      false,
    );
  });
});
