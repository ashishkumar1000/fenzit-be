import {
  buildEngine,
  EMPTY_ROWS,
  makeAdmin,
  makePg,
  MONTH,
  OWNER,
  RUN,
  TENANT,
  type AdminCfg,
  type Query,
  type Row,
} from './payroll-run-engine-test-builder';

/**
 * Remaining run-engine failure and boundary paths that never reach the grid:
 * destroyed-payslip read error, best-effort PDF cleanup read/delete failures,
 * a null-actor claim (unapproved, audit skipped) with a nameless orphan
 * fallback, the empty-window grid guard (no grid read), and 500/300 message
 * truncation on the failed-run row/audit.
 */
const DESTROYED = 'destroyed-1';
const claimed = {
  payroll_runs: { data: { initiated_by: OWNER }, error: null },
};
function build(opts: {
  rows?: AdminCfg['rows'];
  errors?: AdminCfg['errors'];
  single?: AdminCfg['single'];
  fingerprint?: Row[];
  deleteReject?: boolean;
}) {
  const {
    admin,
    queries: adminQueries,
    rpc,
  } = makeAdmin({
    rows: { ...EMPTY_ROWS, ...(opts.rows ?? {}) },
    errors: opts.errors,
    single: opts.single ?? {
      payroll_runs: { data: { initiated_by: OWNER }, error: null },
    },
  });
  const { pg, queries: pgQueries } = makePg({
    fingerprint: opts.fingerprint,
    owner: null,
  });
  const deleteObject = opts.deleteReject
    ? jest.fn(() => Promise.reject(new Error('s3 down')))
    : undefined;
  const engine = buildEngine(admin, pg, { deleteObject });
  return {
    service: engine.service,
    deleteObject: engine.deleteObject,
    adminQueries,
    pgQueries,
    rpc,
  };
}
const failedUpdate = (queries: Query[]) =>
  queries
    .filter((q) => q.table === 'payroll_runs' && q.action === 'update')
    .at(-1);
describe('PayrollRunEngineService.executeRun — residual paths', () => {
  it('fails the run when reading the existing payslips for destroy-and-replace errors', async () => {
    const t = build({
      single: claimed,
      errors: {
        payroll_payslips: (q) =>
          q.selectStr === 'id' ? { message: 'boom' } : null,
      },
    });
    await expect(t.service.executeRun(RUN, TENANT, MONTH)).rejects.toThrow(
      'the existing payslips could not be read',
    );
    expect(failedUpdate(t.adminQueries)?.payload).toMatchObject({
      status: 'failed',
      error_message: 'the existing payslips could not be read',
    });
    expect(t.rpc).toHaveBeenCalledWith(
      'write_audit_row',
      expect.objectContaining({
        p_action: 'payroll.run_failed',
        p_details: expect.objectContaining({
          reason: 'the existing payslips could not be read',
        }),
      }),
    );
  });

  it.each([
    ['the PDF lookup errors', { reportError: true }],
    ['deleting the PDF throws', { reportError: false, deleteReject: true }],
  ])(
    'still completes the run when superseded-PDF cleanup fails (%s)',
    async (_label, opts) => {
      const rows = {
        ...EMPTY_ROWS,
        payroll_payslips: (q: Query) =>
          q.selectStr === 'id' ? [{ id: DESTROYED }] : [],
        report_requests: [{ r2_key: 'payroll/old.pdf' }],
      };
      const t = build({
        rows,
        single: claimed,
        errors: opts.reportError
          ? { report_requests: { message: 'boom' } }
          : undefined,
        deleteReject: opts.deleteReject === true,
      });
      await expect(
        t.service.executeRun(RUN, TENANT, MONTH),
      ).resolves.toBeUndefined();
      expect(
        t.pgQueries.some((q) => q.text.includes("status = 'completed'")),
      ).toBe(true);
      expect(t.rpc).toHaveBeenCalledWith(
        'write_audit_row',
        expect.objectContaining({ p_action: 'payroll.run_completed' }),
      );
      if (opts.reportError) expect(t.deleteObject).not.toHaveBeenCalled();
      else expect(t.deleteObject).toHaveBeenCalledWith('payroll/old.pdf');
    },
  );

  it('completes without auto-approval or audit when the claim has no actor and falls back to a short orphan id', async () => {
    const line = {
      id: 'line-1',
      membership_id: 'abcdefgh-unknown',
      label: 'Bonus',
      amount: '300.00',
      tag: 'bonus',
      status: 'staged',
    };
    const t = build({
      rows: {
        ...EMPTY_ROWS,
        payroll_off_cycle_lines: [line],
        memberships: [],
      },
      single: { payroll_runs: { data: { initiated_by: null }, error: null } },
      fingerprint: [line],
    });
    await t.service.executeRun(RUN, TENANT, MONTH);
    const completed = t.pgQueries.find((q) =>
      q.text.includes("status = 'completed'"),
    );
    expect(completed?.values[2]).toBeNull();
    expect(
      JSON.parse(completed?.values[1] as string).offCycle.orphaned,
    ).toEqual([
      { employee: 'membership abcdefgh', label: 'Bonus', amount: '300.00' },
    ]);
    expect(t.rpc).not.toHaveBeenCalled();
  });

  it('skips all employees and never reads the attendance grid when every window is empty', async () => {
    const person = (id: string, user: string, join_date: string | null) => ({
      id,
      user_id: user,
      join_date,
      exit_date: null,
      employee_code: id,
      users: { name: id },
    });
    const t = build({
      rows: {
        ...EMPTY_ROWS,
        memberships: [
          person('m-nojoin', 'u-nojoin', null),
          person('m-future', 'u-future', '2026-12-15'),
        ],
        salary_structures: [
          {
            membership_id: 'm-future',
            effective_from: '2026-04-01',
            lines: [{ componentId: 'basic-1', amount: '15000.00' }],
          },
        ],
        salary_components: [{ id: 'basic-1', name: 'Basic', is_basic: true }],
      },
      single: claimed,
    });
    await t.service.executeRun(RUN, TENANT, MONTH);
    expect(t.pgQueries.some((q) => q.text.includes('attendance_'))).toBe(false);
    const completed = t.pgQueries.find((q) =>
      q.text.includes("status = 'completed'"),
    );
    const summary = JSON.parse(completed?.values[1] as string) as {
      payslips: number;
      skips: Array<{ reason: string }>;
    };
    expect(summary.payslips).toBe(0);
    expect(summary.skips.map((s) => s.reason).sort()).toEqual([
      'empty_window',
      'missing_join_date',
    ]);
  });

  it('completes a zero-employee run and reports outstanding prior-month recovery balances', async () => {
    const t = build({
      rows: {
        payroll_recovery_lines: [
          {
            id: 'recovery-prior',
            membership_id: 'm-gone',
            month_raised: '2026-10',
            outstanding_amount: '250.00',
            original_amount: '300.00',
          },
        ],
      },
    });
    await t.service.executeRun(RUN, TENANT, MONTH);
    const completed = t.pgQueries.find((q) =>
      q.text.includes("status = 'completed'"),
    );
    expect(JSON.parse(completed?.values[1] as string)).toMatchObject({
      month: MONTH,
      status: 'no_employees',
      divisor: 'fixed-26',
      employees: 0,
      payslips: 0,
      totals: {
        netPay: '0.00',
        grossEarnings: '0.00',
        totalDeductions: '0.00',
      },
      skips: [],
      warnings: [],
      offCycle: { staged: 0, applied: 0, orphaned: [] },
      recovery: {
        outstandingBefore: '250.00',
        outstandingAfter: '250.00',
        raisedThisRun: '0.00',
      },
    });
    expect(
      t.pgQueries.some((q) =>
        q.text.includes('insert into public.payroll_payslips'),
      ),
    ).toBe(false);
  });

  it('truncates the failure message to 500 chars on the run row and 300 in the audit', async () => {
    const long = 'E'.repeat(600);
    const t = build({
      rows: {
        ...EMPTY_ROWS,
        memberships: () => {
          throw new Error(long);
        },
      },
      single: claimed,
    });
    await expect(t.service.executeRun(RUN, TENANT, MONTH)).rejects.toThrow(
      long,
    );
    const failed = failedUpdate(t.adminQueries);
    expect(failed?.payload).toMatchObject({ status: 'failed' });
    expect((failed?.payload as Row).error_message).toHaveLength(500);
    const audit = t.rpc.mock.calls.find(
      (c) => (c[1] as Row).p_action === 'payroll.run_failed',
    );
    expect(((audit?.[1] as Row).p_details as Row).reason).toHaveLength(300);
  });
});
