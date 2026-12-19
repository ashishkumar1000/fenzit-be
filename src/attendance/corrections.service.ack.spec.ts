import { ErrorCode } from '../common/enums/error-code.enum';
import {
  CORRECTIONS_EMPLOYEE as EMP,
  CORRECTIONS_TENANT as TENANT,
  CORRECTIONS_WORK_DATE as WORK_DATE,
  correctionsOwner as owner,
  expectError,
  mockAck,
  resetCorrectionsMocks,
  serviceOver,
  txOver,
} from './corrections-service-test-builder';

/**
 * CorrectionsService.acknowledge contracts (18-2): an idempotent write
 * that 404s a foreign employee, resolves the tenant timezone, refuses an
 * owner subject through assertSubjectWritable, and answers the count of
 * acknowledged mocked attempts.
 */

beforeEach(() => {
  resetCorrectionsMocks();
});

describe('CorrectionsService.acknowledge', () => {
  it('404s a foreign employee and does not ack', async () => {
    await expectError(
      serviceOver(txOver({ exists: '0' }).tx).acknowledge(
        owner,
        EMP,
        WORK_DATE,
      ),
      404,
      ErrorCode.ATTENDANCE_EMPLOYEE_NOT_FOUND,
    );
    expect(mockAck).not.toHaveBeenCalled();
  });

  it('500s when the tenant timezone cannot be resolved', async () => {
    await expectError(
      serviceOver(txOver({ timezone: null }).tx).acknowledge(
        owner,
        EMP,
        WORK_DATE,
      ),
      500,
      ErrorCode.INTERNAL_SERVER_ERROR,
      'tenant timezone',
    );
    expect(mockAck).not.toHaveBeenCalled();
  });

  it('refuses an owner subject through assertSubjectWritable with 403 and does not ack', async () => {
    await expectError(
      serviceOver(txOver({ subjectIsOwner: true }).tx).acknowledge(
        owner,
        EMP,
        WORK_DATE,
      ),
      403,
      ErrorCode.ATTENDANCE_NOT_TRACKED,
      'owner is not tracked',
    );
    expect(mockAck).not.toHaveBeenCalled();
  });

  it('answers the idempotent ack count with the tenant timezone', async () => {
    mockAck.mockResolvedValueOnce(3);
    const { tx } = txOver();
    await expect(
      serviceOver(tx).acknowledge(owner, EMP, WORK_DATE),
    ).resolves.toEqual({ acknowledgedCount: 3 });
    expect(mockAck).toHaveBeenCalledWith(tx, {
      tenantId: TENANT,
      employeeId: EMP,
      workDate: WORK_DATE,
      timezone: 'Asia/Kolkata',
    });
  });
});
