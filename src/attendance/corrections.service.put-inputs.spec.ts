import { ErrorCode } from '../common/enums/error-code.enum';
import {
  CORRECTIONS_EMPLOYEE as EMP,
  CORRECTIONS_WORK_DATE as WORK_DATE,
  correctionsOwner as owner,
  expectError,
  gridRow,
  mockGrid,
  mockInsert,
  mockUpsert,
  resetCorrectionsMocks,
  serviceOver,
  txOver,
} from './corrections-service-test-builder';

/**
 * CorrectionsService.put input contracts (18-2): note hygiene and the
 * 500-char boundary (internal tab/newline allowed), the FR-21 date window
 * (future/untracked dates), and the status-XOR-times arm rule.
 */

beforeEach(() => {
  resetCorrectionsMocks();
});

describe('CorrectionsService.put input rules', () => {
  it('rejects control chars, empty/oversized notes, and accepts a 500-char note with tab/newline', async () => {
    const service = serviceOver(txOver().tx);
    await expectError(
      service.put(owner, EMP, WORK_DATE, { status: 'present' }, 'bad\u0000'),
      422,
      ErrorCode.VALIDATION_ERROR,
      'invalid control characters',
    );
    await expectError(
      service.put(owner, EMP, WORK_DATE, { status: 'present' }, '   '),
      422,
      ErrorCode.VALIDATION_ERROR,
      'between 1 and 500 characters',
    );
    await expectError(
      service.put(
        owner,
        EMP,
        WORK_DATE,
        { status: 'present' },
        'x'.repeat(501),
      ),
      422,
      ErrorCode.VALIDATION_ERROR,
      'between 1 and 500 characters',
    );
    expect(mockUpsert).not.toHaveBeenCalled();

    const note500 = `${'a'.repeat(250)}\t\n${'b'.repeat(248)}`;
    expect(note500).toHaveLength(500);
    await expect(
      service.put(owner, EMP, WORK_DATE, { status: 'present' }, note500),
    ).resolves.toMatchObject({ workDate: WORK_DATE });
    expect(mockInsert).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ note: note500 }),
    );
  });

  it('refuses future dates and untracked dates', async () => {
    const service = serviceOver(txOver().tx);
    await expectError(
      service.put(owner, EMP, '2026-11-25', { status: 'present' }, 'fix'),
      422,
      ErrorCode.ATTENDANCE_FUTURE_DATE,
      'future date',
    );
    mockGrid.mockResolvedValueOnce([
      gridRow({ ctx: { ...gridRow().ctx, tracked: false } }),
    ]);
    await expectError(
      service.put(owner, EMP, WORK_DATE, { status: 'present' }, 'fix'),
      422,
      ErrorCode.ATTENDANCE_DATE_NOT_TRACKED,
      'not tracked',
    );
  });

  it('requires exactly one arm and rejects a checkout without a check-in', async () => {
    const service = serviceOver(txOver().tx);
    await expectError(
      service.put(
        owner,
        EMP,
        WORK_DATE,
        { status: 'present', checkinAt: '2026-11-20T04:00:00Z' },
        'fix',
      ),
      422,
      ErrorCode.VALIDATION_ERROR,
      'exactly one of status or',
    );
    await expectError(
      service.put(owner, EMP, WORK_DATE, {}, 'fix'),
      422,
      ErrorCode.VALIDATION_ERROR,
      'exactly one of status or',
    );
    await expectError(
      service.put(
        owner,
        EMP,
        WORK_DATE,
        { checkoutAt: '2026-11-20T11:00:00Z' },
        'fix',
      ),
      422,
      ErrorCode.VALIDATION_ERROR,
      'checkoutAt is not allowed without checkinAt',
    );
  });
});
