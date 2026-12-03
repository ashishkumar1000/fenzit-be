import { ErrorCode } from '../common/enums/error-code.enum';
import type { SalaryMonthFacts } from './payroll-month-status.service';
import {
  assertAddableMonth,
  assertMonthShape,
  assertMonthUnlocked,
  assertNoRunInProgress,
} from './offcycle-validation';

const facts = (
  overrides: Partial<SalaryMonthFacts> = {},
): SalaryMonthFacts => ({
  today: '2026-12-04',
  firstSalaryMonth: '2026-10',
  lockedMonths: new Set<string>(),
  salaryMonth: '2026-12',
  divisorConvention: 'fixed-26',
  ...overrides,
});

const errorOf = (run: () => unknown) => {
  try {
    run();
    throw new Error('expected a refusal');
  } catch (e) {
    const err = e as { status?: number; getResponse?: () => unknown };
    return {
      status: err.status ?? 0,
      body: (err.getResponse?.() ?? {}) as Record<string, unknown>,
    };
  }
};

const rejectionOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
    throw new Error('expected a refusal');
  } catch (e) {
    const err = e as { status?: number; getResponse?: () => unknown };
    return {
      status: err.status ?? 0,
      body: (err.getResponse?.() ?? {}) as Record<string, unknown>,
    };
  }
};

describe('offcycle-validation — the add gates (28-7)', () => {
  it('accepts the salary month', () => {
    expect(() => assertAddableMonth(facts(), '2026-12')).not.toThrow();
  });

  it.each(['2026-11', '2027-01', '2026-10'])(
    'refuses %s as not the salary month, naming the salary month',
    (month) => {
      const { status, body } = errorOf(() =>
        assertAddableMonth(facts(), month),
      );
      expect(status).toBe(409);
      expect(body['error_code']).toBe(ErrorCode.PAYROLL_NOT_SALARY_MONTH);
      expect(body['message']).toBe(
        'Extra payments can only be added to December 2026',
      );
    },
  );

  it('a locked month answers "locked" even when it is not the salary month', () => {
    const { body } = errorOf(() =>
      assertAddableMonth(
        facts({ lockedMonths: new Set(['2026-11']) }),
        '2026-11',
      ),
    );
    expect(body['error_code']).toBe(ErrorCode.PAYROLL_MONTH_LOCKED);
    expect(body['message']).toBe('November 2026 is locked.');
  });

  it('a locked salary month answers "locked" too', () => {
    const { status, body } = errorOf(() =>
      assertAddableMonth(
        facts({ lockedMonths: new Set(['2026-12']) }),
        '2026-12',
      ),
    );
    expect(status).toBe(409);
    expect(body['error_code']).toBe(ErrorCode.PAYROLL_MONTH_LOCKED);
  });
});

describe('offcycle-validation — month shape', () => {
  it.each(['2026-01', '2026-12'])('accepts %s', (month) => {
    expect(() => assertMonthShape(month)).not.toThrow();
  });

  it.each(['2026-13', '2026-00', '2026-1', 'December 2026', ''])(
    'refuses %s in plain English',
    (month) => {
      const { status, body } = errorOf(() => assertMonthShape(month));
      expect(status).toBe(422);
      expect(body['message']).toBe(
        'month must be a real month written as YYYY-MM',
      );
    },
  );
});

describe('offcycle-validation — the in-transaction checks', () => {
  const tx = (rows: unknown[]) => ({
    query: jest.fn().mockResolvedValue({ rows }),
  });

  it('a close run in progress refuses with 409 and the month in words', async () => {
    const { status, body } = await rejectionOf(
      assertNoRunInProgress(tx([{ id: 'run-1' }]), 'tenant-1', '2026-12'),
    );
    expect(status).toBe(409);
    expect(body['error_code']).toBe(ErrorCode.PAYROLL_RUN_IN_PROGRESS);
    expect(body['message']).toBe(
      'Payroll is running for December 2026. Try again once it finishes.',
    );
  });

  it('no queued or running run passes', async () => {
    await expect(
      assertNoRunInProgress(tx([]), 'tenant-1', '2026-12'),
    ).resolves.toBeUndefined();
  });

  it('a lock row refuses, naming the month', async () => {
    const { status, body } = await rejectionOf(
      assertMonthUnlocked(tx([{ month: '2026-12' }]), 'tenant-1', '2026-12'),
    );
    expect(status).toBe(409);
    expect(body['error_code']).toBe(ErrorCode.PAYROLL_MONTH_LOCKED);
    expect(body['message']).toBe('December 2026 is locked.');
  });

  it('an unlocked month passes', async () => {
    await expect(
      assertMonthUnlocked(tx([]), 'tenant-1', '2026-12'),
    ).resolves.toBeUndefined();
  });
});
