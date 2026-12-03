import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';
import { PayrollRunService } from './payroll-run.service';
import type { PayrollRunEngineService } from './payroll-run-engine.service';
import type {
  PayrollMonthStatusService,
  SalaryMonthFacts,
} from './payroll-month-status.service';
import type { PayrollSettingsService } from './payroll-settings.service';

/**
 * Story 28-3 — the run gate's WIRING. The pure rules are pinned in
 * salary-month.spec.ts; these tests prove `enqueue` actually asks them, in the
 * right order, refuses with 409 and writes nothing, and claims the first
 * salary month only after the gate passes.
 */
const user: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-1',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const factsOf = (patch: Partial<SalaryMonthFacts> = {}): SalaryMonthFacts => ({
  today: '2026-12-03',
  firstSalaryMonth: '2026-09',
  lockedMonths: new Set<string>(),
  salaryMonth: '2026-11',
  divisorConvention: 'fixed-26',
  ...patch,
});

function build(
  opts: {
    facts?: SalaryMonthFacts;
    existingRow?: Record<string, unknown> | null;
    insertError?: { code?: string; message: string } | null;
    winnerRow?: Record<string, unknown> | null;
    claimedMonth?: string;
  } = {},
) {
  const inserted: unknown[] = [];
  const runRow = {
    id: 'run-1',
    month: '2026-11',
    status: 'queued',
    summary: null,
    error_message: null,
    started_at: null,
    finished_at: null,
    created_at: '2026-12-03T00:00:00.000Z',
  };

  const admin = {
    from: jest.fn(() => {
      const b: Record<string, unknown> = {};
      for (const m of ['select', 'eq', 'in', 'order', 'limit', 'update']) {
        b[m] = jest.fn(() => b);
      }
      b['maybeSingle'] = jest.fn(() =>
        Promise.resolve({
          data:
            'existingRow' in opts ? opts.existingRow : (opts.winnerRow ?? null),
          error: null,
        }),
      );
      b['insert'] = jest.fn((row: unknown) => {
        inserted.push(row);
        return b;
      });
      b['single'] = jest.fn(() =>
        Promise.resolve(
          opts.insertError
            ? { data: null, error: opts.insertError }
            : { data: runRow, error: null },
        ),
      );
      return b;
    }),
  };
  const factory = {
    createAdmin: jest.fn(() => admin),
  } as unknown as jest.Mocked<SupabaseClientFactory>;

  const engine = {
    executeRun: jest.fn(() => Promise.resolve()),
  } as unknown as jest.Mocked<PayrollRunEngineService>;
  const monthStatus = {
    facts: jest.fn(() => Promise.resolve(opts.facts ?? factsOf())),
  } as unknown as jest.Mocked<PayrollMonthStatusService>;
  const settings = {
    claimFirstSalaryMonth: jest.fn(() =>
      Promise.resolve(opts.claimedMonth ?? '2026-11'),
    ),
  } as unknown as jest.Mocked<PayrollSettingsService>;

  const service = new PayrollRunService(factory, engine, monthStatus, settings);
  return { service, engine, monthStatus, settings, inserted };
}

const refusal = (e: unknown) => (e as { getResponse(): unknown }).getResponse();

describe('PayrollRunService.enqueue — the salary-month gate wiring (28-3)', () => {
  it('refuses a locked month with PAYROLL_MONTH_LOCKED before claiming anything', async () => {
    const t = build({ facts: factsOf({ lockedMonths: new Set(['2026-11']) }) });
    const err = await t.service
      .enqueue(user, { month: '2026-11' })
      .catch((e) => e);
    expect(refusal(err)).toMatchObject({
      error_code: 'PAYROLL_MONTH_LOCKED',
      message:
        'November 2026 is locked — its payslips are final and cannot be re-run',
    });
    expect(t.settings.claimFirstSalaryMonth).not.toHaveBeenCalled();
    expect(t.inserted).toHaveLength(0);
  });

  it('refuses a month before the salary month, 409, and writes nothing', async () => {
    const t = build();
    const err = await t.service
      .enqueue(user, { month: '2026-08' })
      .catch((e) => e);
    expect(refusal(err)).toMatchObject({
      error_code: 'PAYROLL_NOT_SALARY_MONTH',
      message:
        'August 2026 was paid outside Fenzit — your first salary month is September 2026',
    });
    expect(t.inserted).toHaveLength(0);
  });

  it('refuses a month that has not ended yet', async () => {
    const t = build({
      facts: factsOf({ salaryMonth: '2026-12', today: '2026-12-03' }),
    });
    const err = await t.service
      .enqueue(user, { month: '2026-12' })
      .catch((e) => e);
    expect(refusal(err)).toMatchObject({
      error_code: 'PAYROLL_MONTH_NOT_ENDED',
      message: 'You can run December from 1 January',
    });
  });

  it('refuses a later month while an earlier one is open', async () => {
    const t = build({
      facts: factsOf({ salaryMonth: '2026-10', today: '2026-12-03' }),
    });
    const err = await t.service
      .enqueue(user, { month: '2026-11' })
      .catch((e) => e);
    expect(refusal(err)).toMatchObject({
      error_code: 'PAYROLL_NOT_SALARY_MONTH',
      message: 'Lock October first',
    });
  });

  it('the first run claims the first salary month once, after the gate, then enqueues', async () => {
    const t = build({
      facts: factsOf({ firstSalaryMonth: null, salaryMonth: '2026-11' }),
    });
    const result = await t.service.enqueue(user, { month: '2026-11' });
    expect(t.settings.claimFirstSalaryMonth).toHaveBeenCalledTimes(1);
    expect(t.settings.claimFirstSalaryMonth).toHaveBeenCalledWith(
      'tenant-1',
      '2026-11',
    );
    expect(t.inserted).toHaveLength(1);
    expect(t.engine.executeRun).toHaveBeenCalledWith(
      'run-1',
      'tenant-1',
      '2026-11',
    );
    expect(result).toMatchObject({ id: 'run-1', status: 'queued' });
  });

  it('does not claim when the company already has a first salary month', async () => {
    const t = build();
    await t.service.enqueue(user, { month: '2026-11' });
    expect(t.settings.claimFirstSalaryMonth).not.toHaveBeenCalled();
  });

  it('a concurrent first run that saved another month is refused, and nothing is written', async () => {
    const t = build({
      facts: factsOf({ firstSalaryMonth: null, salaryMonth: '2026-11' }),
      claimedMonth: '2026-10',
    });
    const err = await t.service
      .enqueue(user, { month: '2026-11' })
      .catch((e) => e);
    // October is now the salary month, and November is "Lock October first".
    expect(refusal(err)).toMatchObject({
      error_code: 'PAYROLL_NOT_SALARY_MONTH',
      message: 'Lock October first',
    });
    expect(t.inserted).toHaveLength(0);
    expect(t.engine.executeRun).not.toHaveBeenCalled();
  });

  it('returns the existing queued run instead of enqueuing a second one', async () => {
    const t = build({
      existingRow: {
        id: 'run-existing',
        month: '2026-11',
        status: 'queued',
        summary: null,
        error_message: null,
        started_at: null,
        finished_at: null,
        created_at: new Date().toISOString(),
      },
    });
    await expect(
      t.service.enqueue(user, { month: '2026-11' }),
    ).resolves.toMatchObject({ id: 'run-existing' });
    expect(t.inserted).toHaveLength(0);
    expect(t.engine.executeRun).not.toHaveBeenCalled();
  });

  it('a duplicate enqueue race answers the winner', async () => {
    const t = build({
      insertError: { code: '23505', message: 'duplicate' },
      winnerRow: {
        id: 'run-winner',
        month: '2026-11',
        status: 'queued',
        summary: null,
        error_message: null,
        started_at: null,
        finished_at: null,
        created_at: '2026-12-03T00:00:00.000Z',
      },
    });
    await expect(
      t.service.enqueue(user, { month: '2026-11' }),
    ).resolves.toMatchObject({ id: 'run-winner' });
  });

  it('rejects a malformed month before any read', async () => {
    const t = build();
    await expect(
      t.service.enqueue(user, { month: '2026-13' }),
    ).rejects.toMatchObject({ status: 422 });
    expect(t.monthStatus.facts).not.toHaveBeenCalled();
  });
});
