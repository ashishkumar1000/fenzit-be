import { HttpException, HttpStatus } from '@nestjs/common';
import { ErrorCode } from '../common/enums/error-code.enum';
import {
  CORRECTIONS_EMPLOYEE as EMP,
  CORRECTIONS_WORK_DATE as WORK_DATE,
  correctionsOwner as owner,
  expectError,
  gridRow,
  mockGrid,
  mockPayroll,
  mockUpsert,
  resetCorrectionsMocks,
  serviceOver,
  txOver,
} from './corrections-service-test-builder';

/**
 * CorrectionsService.put pre-write gates (18-2): route params/tenant,
 * payroll lock, employee 404, subject authority and the empty-grid 500.
 */

beforeEach(() => {
  resetCorrectionsMocks();
});

describe('CorrectionsService.put pre-write gates', () => {
  it('refuses malformed route params and missing tenant before any read', async () => {
    const service = serviceOver(txOver().tx);
    await expectError(
      Promise.resolve().then(() =>
        service.put(owner, 'not-a-uuid', WORK_DATE, { status: 'present' }, 'x'),
      ),
      422,
      ErrorCode.VALIDATION_ERROR,
      'employeeId must be a UUID',
    );
    await expectError(
      Promise.resolve().then(() =>
        service.put(owner, EMP, '2026-02-30', { status: 'present' }, 'x'),
      ),
      422,
      ErrorCode.VALIDATION_ERROR,
      'workDate must be a valid calendar date',
    );
    await expectError(
      Promise.resolve().then(() =>
        service.put(
          { ...owner, tenantId: null },
          EMP,
          WORK_DATE,
          { status: 'present' },
          'x',
        ),
      ),
      400,
      ErrorCode.VALIDATION_ERROR,
    );
    expect(mockGrid).not.toHaveBeenCalled();
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it('propagates a locked payroll month refusal before reading the day', async () => {
    mockPayroll.mockRejectedValueOnce(
      new HttpException(
        { error_code: ErrorCode.PAYROLL_MONTH_LOCKED, message: 'locked' },
        HttpStatus.CONFLICT,
      ),
    );
    await expectError(
      serviceOver(txOver().tx).put(
        owner,
        EMP,
        WORK_DATE,
        { status: 'present' },
        'x',
      ),
      409,
      ErrorCode.PAYROLL_MONTH_LOCKED,
    );
    expect(mockGrid).not.toHaveBeenCalled();
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it('404s an employee outside the tenant without writing', async () => {
    await expectError(
      serviceOver(txOver({ exists: '0' }).tx).put(
        owner,
        EMP,
        WORK_DATE,
        { status: 'present' },
        'x',
      ),
      404,
      ErrorCode.ATTENDANCE_EMPLOYEE_NOT_FOUND,
    );
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it('refuses an owner subject through assertSubjectWritable with 403 and writes nothing', async () => {
    await expectError(
      serviceOver(txOver({ subjectIsOwner: true }).tx).put(
        owner,
        EMP,
        WORK_DATE,
        { status: 'present' },
        'fix',
      ),
      403,
      ErrorCode.ATTENDANCE_NOT_TRACKED,
      'owner is not tracked',
    );
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it('500s when the day grid returns no row for the day', async () => {
    mockGrid.mockResolvedValueOnce([]);
    await expectError(
      serviceOver(txOver().tx).put(
        owner,
        EMP,
        WORK_DATE,
        { status: 'present' },
        'fix',
      ),
      500,
      ErrorCode.INTERNAL_SERVER_ERROR,
      'Failed to read the correction facts',
    );
    expect(mockUpsert).not.toHaveBeenCalled();
  });
});
