import { ErrorCode } from '../common/enums/error-code.enum';
import { approveRefusal, lockRefusal, type LockGateInput } from './lock-gate';

/**
 * Story 28-4 — the one rule book for locking. Every sentence a user sees is
 * pinned here, and so is the gate ORDER (a non-owner always gets the 403; the
 * month rules outrank run state).
 */
const base: LockGateInput = {
  month: '2026-11',
  today: '2026-12-03',
  firstSalaryMonth: '2026-09',
  salaryMonth: '2026-11',
  callerId: 'owner-1',
  owner: { userId: 'owner-1', name: 'Asha', disabled: false },
  locked: false,
  runInFlight: false,
  hasCompletedRun: true,
  lastRunDivisor: 'fixed-26',
  divisor: 'fixed-26',
  stagedExtras: 0,
  latestRunApproved: true,
};

const withInput = (patch: Partial<LockGateInput>) => ({ ...base, ...patch });

describe('lockRefusal — staged extra payments (28-11)', () => {
  it('refuses one staged payment in the singular and several in the plural', () => {
    const one = lockRefusal(withInput({ stagedExtras: 1 }));
    expect(one?.code).toBe(ErrorCode.PAYROLL_EXTRAS_NOT_IN_RUN);
    expect(one?.httpStatus).toBe(409);
    expect(one?.message).toBe(
      '1 extra payment for November 2026 is not in the last run — run again, or cancel it if the Employee has left',
    );

    const many = lockRefusal(withInput({ stagedExtras: 3 }));
    expect(many?.message).toBe(
      '3 extra payments for November 2026 are not in the last run — run again, or cancel any for Employees who have left',
    );
  });

  it('says "run payroll first" before the staged sentence, and "run again" for a divisor change', () => {
    expect(
      lockRefusal(
        withInput({
          stagedExtras: 1,
          hasCompletedRun: false,
          lastRunDivisor: null,
        }),
      )?.code,
    ).toBe(ErrorCode.PAYROLL_MONTH_NOT_RUN);
    expect(
      lockRefusal(withInput({ stagedExtras: 1, lastRunDivisor: 'fixed-30' }))
        ?.code,
    ).toBe(ErrorCode.PAYROLL_DIVISOR_CHANGED);
  });

  it('a run in flight outranks the staged sentence', () => {
    expect(
      lockRefusal(withInput({ stagedExtras: 2, runInFlight: true }))?.code,
    ).toBe(ErrorCode.PAYROLL_RUN_IN_PROGRESS);
  });
});

describe('lockRefusal (story 28-4)', () => {
  it('lets the owner lock the ended salary month with a matching divisor', () => {
    expect(lockRefusal(base)).toBeNull();
  });

  describe('who may lock — 403', () => {
    it('a non-owner is refused, whatever the month state', () => {
      for (const patch of [
        {},
        { stagedExtras: 2 },
        { locked: true },
        { month: '2026-08' },
        { runInFlight: true },
        { hasCompletedRun: false },
        { lastRunDivisor: 'fixed-30' as const },
      ]) {
        expect(
          lockRefusal(withInput({ callerId: 'admin-2', ...patch })),
        ).toMatchObject({
          code: ErrorCode.PAYROLL_OWNER_ONLY,
          httpStatus: 403,
          message: 'Only Asha can lock salary',
        });
      }
    });

    it('a non-owner sees the disabled-owner copy when the owner cannot log in', () => {
      expect(
        lockRefusal(
          withInput({
            callerId: 'admin-2',
            owner: { userId: 'owner-1', name: 'Asha', disabled: true },
          }),
        ),
      ).toMatchObject({
        httpStatus: 403,
        message:
          "Asha's account is disabled — ask Fenzit support to enable it or to change the owner",
      });
    });

    it('the disabled-owner copy is only for someone else (a disabled owner cannot sign in)', () => {
      // The guard refuses a disabled account with 401 before the lock runs,
      // so the lock gate falls through to the month rules for that row.
      expect(
        lockRefusal(
          withInput({
            callerId: 'owner-1',
            owner: { userId: 'owner-1', name: 'Asha', disabled: true },
          }),
        ),
      ).toBeNull();
    });

    it('a company with no owner refuses everyone', () => {
      expect(
        lockRefusal(withInput({ owner: null, callerId: 'admin-2' })),
      ).toMatchObject({
        code: ErrorCode.PAYROLL_OWNER_ONLY,
        httpStatus: 403,
        message:
          'This company has no owner set — ask Fenzit support to set one before salary can be locked',
      });
    });

    it('a blank or missing owner name reads as "the company owner"', () => {
      for (const name of [null, '', '   ']) {
        expect(
          lockRefusal(
            withInput({
              callerId: 'admin-2',
              owner: { userId: 'owner-1', name, disabled: false },
            }),
          ),
        ).toMatchObject({ message: 'Only the company owner can lock salary' });
      }
    });
  });

  describe('the month state — 409', () => {
    it('an already-locked month', () => {
      expect(lockRefusal(withInput({ locked: true }))).toMatchObject({
        code: ErrorCode.PAYROLL_MONTH_LOCKED,
        httpStatus: 409,
        message:
          'November 2026 is already locked — a lock is permanent and cannot be undone',
      });
    });

    it('a month before the salary month, naming the first salary month', () => {
      expect(lockRefusal(withInput({ month: '2026-08' }))).toMatchObject({
        code: ErrorCode.PAYROLL_NOT_SALARY_MONTH,
        message:
          'August 2026 was paid outside Fenzit — your first salary month is September 2026',
      });
    });

    it('a month that has not ended, and the boundary at the 1st', () => {
      expect(lockRefusal(withInput({ today: '2026-11-30' }))).toMatchObject({
        code: ErrorCode.PAYROLL_MONTH_NOT_ENDED,
        message: 'You can lock November from 1 December',
      });
      expect(lockRefusal(withInput({ today: '2026-12-01' }))).toBeNull();
    });

    it('a December→January rollover names January', () => {
      expect(
        lockRefusal(
          withInput({
            month: '2026-12',
            salaryMonth: '2026-12',
            today: '2026-12-31',
            firstSalaryMonth: '2026-09',
          }),
        ),
      ).toMatchObject({ message: 'You can lock December from 1 January' });
    });

    it('a later month that has ended says which month to lock first', () => {
      expect(
        lockRefusal(withInput({ month: '2026-11', salaryMonth: '2026-10' })),
      ).toMatchObject({
        code: ErrorCode.PAYROLL_NOT_SALARY_MONTH,
        message: 'Lock October first',
      });
    });

    it('a month two or more ahead names the month to lock first', () => {
      expect(
        lockRefusal(withInput({ month: '2027-02', today: '2027-03-01' })),
      ).toMatchObject({
        code: ErrorCode.PAYROLL_NOT_SALARY_MONTH,
        message: 'Lock November first',
      });
    });

    it('the month rules outrank run state ("from 1 January", never "run payroll first")', () => {
      expect(
        lockRefusal(
          withInput({
            month: '2026-12',
            salaryMonth: '2026-12',
            today: '2026-12-03',
            runInFlight: true,
            hasCompletedRun: false,
          }),
        ),
      ).toMatchObject({ code: ErrorCode.PAYROLL_MONTH_NOT_ENDED });
    });

    it('a run in progress', () => {
      expect(lockRefusal(withInput({ runInFlight: true }))).toMatchObject({
        code: ErrorCode.PAYROLL_RUN_IN_PROGRESS,
        message:
          'The November 2026 run is still in progress — wait for it to finish, then lock; if it seems stuck, re-running the month reclaims it',
      });
    });

    it('no completed run', () => {
      expect(lockRefusal(withInput({ hasCompletedRun: false }))).toMatchObject({
        code: ErrorCode.PAYROLL_MONTH_NOT_RUN,
        message:
          'November 2026 has no completed payroll run yet — run payroll first, then lock',
      });
    });

    it('a changed divisor, and an unknown one, both ask for a re-run', () => {
      for (const lastRunDivisor of ['fixed-30', null] as const) {
        expect(lockRefusal(withInput({ lastRunDivisor }))).toMatchObject({
          code: ErrorCode.PAYROLL_DIVISOR_CHANGED,
          message:
            'The wage divisor was changed after the last November run — run November again, then lock',
        });
      }
    });

    it('the same divisor passes on all three conventions', () => {
      for (const d of ['fixed-26', 'fixed-30', 'calendar'] as const) {
        expect(
          lockRefusal(withInput({ divisor: d, lastRunDivisor: d })),
        ).toBeNull();
      }
    });
  });
});

describe('approval (28-19)', () => {
  it('lock needs an approved run, with the exact sentence', () => {
    const r = lockRefusal(withInput({ latestRunApproved: false }));
    expect(r?.code).toBe(ErrorCode.PAYROLL_RUN_NOT_APPROVED);
    expect(r?.httpStatus).toBe(409);
    expect(r?.message).toBe('Approve the November run first, then lock');
  });

  it('the approval check is last: every older refusal keeps its own sentence', () => {
    const open = { latestRunApproved: false };
    for (const patch of [
      { locked: true },
      { runInFlight: true },
      { hasCompletedRun: false, lastRunDivisor: null },
      { lastRunDivisor: 'fixed-30' as const },
      { stagedExtras: 1 },
      { callerId: 'someone-else' },
      { owner: null },
    ]) {
      const withApproval = lockRefusal(withInput({ ...patch, ...open }));
      const without = lockRefusal(withInput(patch));
      expect(withApproval).toEqual(without);
      expect(withApproval?.code).not.toBe(ErrorCode.PAYROLL_RUN_NOT_APPROVED);
    }
  });

  it('approveRefusal ignores the approval itself and agrees with the lock otherwise', () => {
    expect(approveRefusal(withInput({ latestRunApproved: false }))).toBeNull();
    expect(approveRefusal(withInput({ latestRunApproved: true }))).toBeNull();
    for (const patch of [
      { locked: true },
      { runInFlight: true },
      { hasCompletedRun: false, lastRunDivisor: null },
      { lastRunDivisor: 'fixed-30' as const },
      { stagedExtras: 2 },
      { callerId: 'someone-else' },
      { owner: null },
      {
        callerId: 'admin-2',
        owner: { userId: 'owner-1', name: 'Asha', disabled: true },
      },
      { today: '2026-11-20' },
    ]) {
      // Same refusal, in the approve verb where the sentence names one.
      const a = approveRefusal(withInput(patch));
      const l = lockRefusal(withInput(patch));
      expect(a).not.toBeNull();
      expect(a?.code).toBe(l?.code);
      expect(a?.httpStatus).toBe(l?.httpStatus);
    }
  });

  it('a non-owner is told who can approve, in the approve verb', () => {
    const r = approveRefusal(withInput({ callerId: 'admin-2' }));
    expect(r?.code).toBe(ErrorCode.PAYROLL_OWNER_ONLY);
    expect(r?.httpStatus).toBe(403);
    expect(r?.message).toBe('Only Asha can approve salary');
    expect(
      approveRefusal(withInput({ callerId: 'admin-2', owner: null }))?.message,
    ).toContain('before salary can be approved');
  });
});
