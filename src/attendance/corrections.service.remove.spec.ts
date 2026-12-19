import { HttpException, HttpStatus } from '@nestjs/common';
import { ErrorCode } from '../common/enums/error-code.enum';
import {
  CORRECTIONS_EMPLOYEE as EMP,
  CORRECTIONS_TENANT as TENANT,
  CORRECTIONS_WORK_DATE as WORK_DATE,
  correctionsOwner as owner,
  expectError,
  gridRow,
  mockGrid,
  mockInsert,
  mockPayroll,
  mockSoftDelete,
  resetCorrectionsMocks,
  serviceOver,
  txOver,
} from './corrections-service-test-builder';

/**
 * CorrectionsService.remove contracts (18-2): soft delete is idempotent
 * (own retry -> deleted:false, no audit row on zero rows), a removal audit
 * carries the old value and empty new value, the payroll lock refuses the
 * edit before any state read, and an owner subject is refused 403.
 */

beforeEach(() => {
  resetCorrectionsMocks();
});

describe('CorrectionsService.remove', () => {
  it('404s a foreign employee and refuses untracked dates', async () => {
    await expectError(
      serviceOver(txOver({ exists: '0' }).tx).remove(owner, EMP, WORK_DATE),
      404,
      ErrorCode.ATTENDANCE_EMPLOYEE_NOT_FOUND,
    );
    mockGrid.mockResolvedValueOnce([
      gridRow({ ctx: { ...gridRow().ctx, tracked: false } }),
    ]);
    await expectError(
      serviceOver(txOver().tx).remove(owner, EMP, WORK_DATE),
      422,
      ErrorCode.ATTENDANCE_DATE_NOT_TRACKED,
    );
    expect(mockSoftDelete).not.toHaveBeenCalled();
  });

  it('refuses a locked payroll month with 409 before reading the grid', async () => {
    mockPayroll.mockRejectedValueOnce(
      new HttpException(
        { error_code: ErrorCode.PAYROLL_MONTH_LOCKED, message: 'locked' },
        HttpStatus.CONFLICT,
      ),
    );
    await expectError(
      serviceOver(txOver().tx).remove(owner, EMP, WORK_DATE),
      409,
      ErrorCode.PAYROLL_MONTH_LOCKED,
      'locked',
    );
    expect(mockGrid).not.toHaveBeenCalled();
    expect(mockSoftDelete).not.toHaveBeenCalled();
  });

  it('refuses an owner subject through assertSubjectWritable with 403 and no soft delete', async () => {
    await expectError(
      serviceOver(txOver({ subjectIsOwner: true }).tx).remove(
        owner,
        EMP,
        WORK_DATE,
      ),
      403,
      ErrorCode.ATTENDANCE_NOT_TRACKED,
      'owner is not tracked',
    );
    expect(mockGrid).not.toHaveBeenCalled();
    expect(mockSoftDelete).not.toHaveBeenCalled();
  });

  it('returns deleted:false when nothing active exists or the date is future', async () => {
    const service = serviceOver(txOver().tx);
    await expect(service.remove(owner, EMP, WORK_DATE)).resolves.toEqual({
      deleted: false,
    });
    expect(mockSoftDelete).not.toHaveBeenCalled();
    mockGrid.mockResolvedValue([
      gridRow({
        workDate: '2026-11-25',
        override: {
          employee_id: EMP,
          work_date: '2026-11-25',
          status: 'present',
          manual_checkin_at: null,
          manual_checkout_at: null,
        },
      }),
    ]);
    await expect(service.remove(owner, EMP, '2026-11-25')).resolves.toEqual({
      deleted: false,
    });
    expect(mockSoftDelete).not.toHaveBeenCalled();
  });

  it('soft-deletes an active override, audits it and scopes the write', async () => {
    mockGrid.mockResolvedValue([
      gridRow({
        override: {
          employee_id: EMP,
          work_date: WORK_DATE,
          status: null,
          manual_checkin_at: '2026-11-20T04:00:00.000Z',
          manual_checkout_at: null,
        },
      }),
    ]);
    const { tx } = txOver();
    await expect(
      serviceOver(tx).remove(owner, EMP, WORK_DATE),
    ).resolves.toEqual({ deleted: true });
    expect(mockSoftDelete).toHaveBeenCalledWith(tx, TENANT, EMP, WORK_DATE);
    expect(mockInsert).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        note: 'Removed correction',
        oldValue: {
          status: null,
          checkinAt: '2026-11-20T09:30:00+05:30',
          checkoutAt: null,
        },
        newValue: { status: null, checkinAt: null, checkoutAt: null },
      }),
    );
  });

  it('returns deleted:false and skips the audit row when the soft delete lands zero rows', async () => {
    mockGrid.mockResolvedValue([
      gridRow({
        override: {
          employee_id: EMP,
          work_date: WORK_DATE,
          status: 'present',
          manual_checkin_at: null,
          manual_checkout_at: null,
        },
      }),
    ]);
    mockSoftDelete.mockResolvedValueOnce(0);
    const { tx } = txOver();
    await expect(
      serviceOver(tx).remove(owner, EMP, WORK_DATE),
    ).resolves.toEqual({ deleted: false });
    expect(mockInsert).not.toHaveBeenCalled();
  });
});
