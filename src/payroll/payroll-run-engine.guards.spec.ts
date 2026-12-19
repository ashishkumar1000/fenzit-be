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
  type PgCfg,
  type Row,
} from './payroll-run-engine-test-builder';
/**
 * The run executor's guards and failure paths: zero-employee completion,
 * every config-load failure, claim refusal, transaction guards (superseded
 * run, locked month, extras changed), a non-Error throw and failed-run
 * bookkeeping (status + audit row).
 */
const ORPHAN = 'orphan-1';
const claimed: AdminCfg['single'] = {
  payroll_runs: { data: { initiated_by: OWNER }, error: null },
};
function build(adminCfg: AdminCfg = {}, pgCfg: PgCfg = {}) {
  const { admin, queries, rpc } = makeAdmin(adminCfg);
  const { pg, queries: pgQueries } = makePg(pgCfg);
  const { service } = buildEngine(admin, pg);
  return { service, queries, rpc, pgQueries };
}
describe('PayrollRunEngineService.executeRun — guards and failures', () => {
  it('completes a zero-employee run with no payslips and lists staged lines as orphaned', async () => {
    const orphanLine = {
      id: 'line-1',
      membership_id: ORPHAN,
      label: 'Bonus',
      amount: '300.00',
      tag: 'bonus',
      status: 'staged',
    };
    const t = build(
      {
        rows: {
          ...EMPTY_ROWS,
          payroll_off_cycle_lines: [orphanLine],
          memberships: (q) =>
            q.selectStr.startsWith('id, users')
              ? [{ id: ORPHAN, users: { name: 'Gone' } }]
              : [],
        },
        single: claimed,
      },
      { fingerprint: [orphanLine] },
    );
    await t.service.executeRun(RUN, TENANT, MONTH);
    const completed = t.pgQueries.find((q) =>
      q.text.includes("status = 'completed'"),
    );
    expect(JSON.parse(completed?.values[1] as string)).toMatchObject({
      status: 'no_employees',
      employees: 0,
      payslips: 0,
      offCycle: {
        staged: 1,
        applied: 0,
        orphaned: [{ employee: 'Gone', label: 'Bonus', amount: '300.00' }],
      },
    });
    expect(
      t.pgQueries.some((q) =>
        q.text.includes('insert into public.payroll_payslips'),
      ),
    ).toBe(false);
  });
  it.each([
    ['payroll_deduction_heads', 'the deduction heads could not be loaded'],
    ['payroll_pf_config', 'the PF config could not be loaded'],
    ['payroll_esi_config', 'the ESI config could not be loaded'],
    ['payroll_esi_exclusions', 'the ESI exclusions could not be loaded'],
    ['memberships', 'the employee population could not be loaded'],
    ['salary_structures', 'the salary structures could not be loaded'],
    ['salary_components', 'the component library could not be loaded'],
    ['payroll_pf_exclusions', 'the PF exclusions could not be loaded'],
    ['tenants', 'the company could not be loaded'],
    ['payroll_run_overrides', 'the run overrides could not be loaded'],
    ['payroll_recovery_lines', 'the recovery lines could not be loaded'],
    ['payroll_off_cycle_lines', 'the off-cycle lines could not be loaded'],
    ['payroll_payslips', 'the prior payslips could not be loaded'],
  ])(
    'fails the run and records payroll.run_failed when %s cannot load',
    async (table, message) => {
      const t = build({
        rows: EMPTY_ROWS,
        single: claimed,
        errors: { [table]: { message: 'db down' } },
      });
      await expect(t.service.executeRun(RUN, TENANT, MONTH)).rejects.toThrow(
        message,
      );
      const failed = t.queries
        .filter((q) => q.table === 'payroll_runs' && q.action === 'update')
        .at(-1);
      expect(failed?.payload).toMatchObject({
        status: 'failed',
        error_message: message,
      });
      expect(t.rpc).toHaveBeenCalledWith(
        'write_audit_row',
        expect.objectContaining({
          p_action: 'payroll.run_failed',
          p_details: { month: MONTH, reason: message },
        }),
      );
    },
  );
  it('fails loudly when earlier applied extras cannot be read', async () => {
    const t = build({ single: claimed }, { failPriorRead: true });
    await expect(t.service.executeRun(RUN, TENANT, MONTH)).rejects.toThrow(
      'the earlier extra payments could not be loaded',
    );
  });
  it('fails the run when the queue claim is refused, before writing any audit with a null actor', async () => {
    const t = build({
      single: {
        payroll_runs: { data: null, error: { message: 'not queued' } },
      },
    });
    await expect(t.service.executeRun(RUN, TENANT, MONTH)).rejects.toThrow(
      'the run could not be claimed from the queue',
    );
    const failed = t.queries
      .filter((q) => q.table === 'payroll_runs' && q.action === 'update')
      .at(-1);
    expect(failed?.payload).toMatchObject({
      status: 'failed',
      error_message: 'the run could not be claimed from the queue',
    });
    expect(t.rpc).not.toHaveBeenCalled();
  });
  it.each([
    [
      'a superseded run',
      { status: 'completed' },
      'the run was superseded while computing',
    ],
    [
      'a month locked while the run was queued',
      { locks: [{ month: MONTH }] },
      '2026-11 is locked for payroll — the run cannot replace its payslips',
    ],
    [
      'extras changed while calculating',
      {
        fingerprint: [
          {
            id: 'l1',
            membership_id: 'm1',
            label: 'Bonus',
            amount: '100.00',
            tag: 'bonus',
            status: 'staged',
          },
        ],
      },
      'Extra payments for November 2026 changed while payroll was calculating. Run November 2026 again.',
    ],
  ])(
    'aborts the write transaction for %s, marks the run failed and audits the reason',
    async (_label, pgCfg, message) => {
      const t = build({ single: claimed }, pgCfg);
      await expect(t.service.executeRun(RUN, TENANT, MONTH)).rejects.toThrow(
        message,
      );
      const failed = t.queries
        .filter((q) => q.table === 'payroll_runs' && q.action === 'update')
        .at(-1);
      expect(failed?.payload).toMatchObject({
        status: 'failed',
        error_message: message,
      });
      expect(t.rpc).toHaveBeenCalledWith(
        'write_audit_row',
        expect.objectContaining({
          p_action: 'payroll.run_failed',
          p_details: { month: MONTH, reason: message },
        }),
      );
    },
  );
  it('turns a non-Error rejection into the pinned unknown-reason failure', async () => {
    const t = build({
      rows: {
        ...EMPTY_ROWS,
        memberships: () => {
          throw 'boom';
        },
      },
      single: claimed,
    });
    await expect(t.service.executeRun(RUN, TENANT, MONTH)).rejects.toBe('boom');
    const failed = t.queries
      .filter((q) => q.table === 'payroll_runs' && q.action === 'update')
      .at(-1);
    expect(failed?.payload).toMatchObject({
      status: 'failed',
      error_message: 'the run failed for an unknown reason',
    });
  });
});
