import { ErrorCode } from '../common/enums/error-code.enum';
import type { SalaryMonthFacts } from './payroll-month-status.service';
import {
  assertAddableMonth,
  assertMonthShape,
  assertMonthUnlocked,
  assertNoRunInProgress,
  loadActiveEmployee,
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

describe('offcycle-validation — loadActiveEmployee', () => {
  const member = (over: Record<string, unknown> = {}) => ({
    id: 'm1',
    user_id: 'user-1',
    is_owner: false,
    status: 'active',
    join_date: '2026-01-01',
    exit_date: null,
    users: { name: 'Asha' },
    ...over,
  });
  type AdminOpts = {
    membership?: { data: unknown; error: unknown };
    structure?: { data: unknown; error: unknown };
  };
  function adminFor(opts: AdminOpts) {
    const eqByTable: Record<string, Array<[string, unknown]>> = {
      memberships: [],
      salary_structures: [],
    };
    const lteCalls: Array<[string, unknown]> = [];
    const orderCalls: Array<[string, unknown]> = [];
    const limitCalls: number[] = [];
    const from = jest.fn((table: string) => {
      if (table === 'memberships') {
        const membership = opts.membership ?? {
          data: member(),
          error: null,
        };
        const qb: Record<string, unknown> = {};
        qb['select'] = jest.fn(() => qb);
        qb['eq'] = jest.fn((col: string, val: unknown) => {
          eqByTable['memberships'].push([col, val]);
          return qb;
        });
        qb['maybeSingle'] = jest.fn(() => Promise.resolve(membership));
        return qb;
      }
      if (table === 'salary_structures') {
        const structure = opts.structure ?? {
          data: [{ effective_from: '2026-01-01' }],
          error: null,
        };
        const qb: Record<string, unknown> = {};
        qb['select'] = jest.fn(() => qb);
        qb['eq'] = jest.fn((col: string, val: unknown) => {
          eqByTable['salary_structures'].push([col, val]);
          return qb;
        });
        qb['lte'] = jest.fn((col: string, val: unknown) => {
          lteCalls.push([col, val]);
          return qb;
        });
        qb['order'] = jest.fn((col: string, order: unknown) => {
          orderCalls.push([col, order]);
          return qb;
        });
        qb['limit'] = jest.fn((n: number) => {
          limitCalls.push(n);
          return qb;
        });
        qb['then'] = (
          resolve: (v: unknown) => unknown,
          reject: (e: unknown) => unknown,
        ) => Promise.resolve(structure).then(resolve, reject);
        return qb;
      }
      throw new Error(`unexpected table ${table}`);
    });
    return { from, eqByTable, lteCalls, orderCalls, limitCalls };
  }

  it('returns the active employee snapshot with tenant-scoped, month-bounded queries', async () => {
    const logger = { error: jest.fn() } as never;
    const admin = adminFor({});
    const out = await loadActiveEmployee(
      admin as never,
      logger,
      'tenant-1',
      'm1',
      '2026-12',
    );
    expect(out).toEqual({
      userId: 'user-1',
      name: 'Asha',
      exitDate: null,
      isOwner: false,
      status: 'active',
      joinDate: '2026-01-01',
    });
    expect(admin.eqByTable['memberships']).toEqual([
      ['id', 'm1'],
      ['tenant_id', 'tenant-1'],
    ]);
    expect(admin.eqByTable['salary_structures']).toEqual([
      ['membership_id', 'm1'],
      ['tenant_id', 'tenant-1'],
    ]);
    expect(admin.lteCalls).toEqual([['effective_from', '2026-12-01']]);
    expect(admin.orderCalls).toEqual([
      ['effective_from', { ascending: false }],
    ]);
    expect(admin.limitCalls).toEqual([1]);
  });

  it.each([
    [
      'membership',
      { membership: { data: null, error: { message: 'db down' } } },
    ],
    [
      'salary-structure',
      { structure: { data: null, error: { message: 'db down' } } },
    ],
  ] as Array<[string, AdminOpts]>)(
    'turns a failed %s read into a 500 and logs it',
    async (_label, opts) => {
      const logger = { error: jest.fn() };
      await expect(
        loadActiveEmployee(
          adminFor(opts) as never,
          logger as never,
          'tenant-1',
          'm1',
          '2026-12',
        ),
      ).rejects.toMatchObject({
        status: 500,
        response: { message: 'Failed to add the extra payment' },
      });
      expect(logger.error).toHaveBeenCalled();
    },
  );

  it('refuses the owner with a 422 naming the rule', async () => {
    const logger = { error: jest.fn() } as never;
    await expect(
      loadActiveEmployee(
        adminFor({
          membership: {
            data: member({ is_owner: true, users: { name: 'Owner' } }),
            error: null,
          },
        }) as never,
        logger,
        'tenant-1',
        'm1',
        '2026-12',
      ),
    ).rejects.toMatchObject({
      status: 422,
      response: { message: 'The owner is not paid through payroll.' },
    });
  });
});
