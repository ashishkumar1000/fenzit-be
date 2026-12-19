import { ErrorCode } from '../common/enums/error-code.enum';
import {
  CORRECTIONS_EMPLOYEE as EMP,
  CORRECTIONS_OWNER_ID as OWNER,
  CORRECTIONS_TENANT as TENANT,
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
 * CorrectionsService.put instant anchoring (D4, 16-2): check-in/check-out
 * instants anchor to the work date in tenant time (checkout may spill to
 * the next day), never sit in the future of DB now, and a check-in-only
 * correction carries a null checkout.
 */

beforeEach(() => {
  resetCorrectionsMocks();
});

describe('CorrectionsService.put instants and old-value seeding', () => {
  it('anchors check-in/check-out instants to the work date in tenant time', async () => {
    const service = serviceOver(txOver().tx);
    await expectError(
      service.put(
        owner,
        EMP,
        WORK_DATE,
        { checkinAt: '2026-11-19T04:00:00Z' },
        'fix',
      ),
      422,
      ErrorCode.ATTENDANCE_INVALID_RANGE,
      'checkinAt must fall on the work date',
    );
    await expectError(
      service.put(
        owner,
        EMP,
        WORK_DATE,
        {
          checkinAt: '2026-11-20T04:00:00Z',
          checkoutAt: '2026-11-21T20:00:00Z',
        },
        'fix',
      ),
      422,
      ErrorCode.ATTENDANCE_INVALID_RANGE,
      'checkoutAt must fall on the work date (or the next day)',
    );
    await expectError(
      service.put(
        owner,
        EMP,
        WORK_DATE,
        {
          checkinAt: '2026-11-20T04:00:00Z',
          checkoutAt: '2026-11-20T04:00:00Z',
        },
        'fix',
      ),
      422,
      ErrorCode.ATTENDANCE_INVALID_RANGE,
      'checkoutAt must be after checkinAt',
    );
  });

  it('refuses check-in and check-out instants in the future of DB now', async () => {
    mockGrid.mockResolvedValue([gridRow({ today: '2026-11-20' })]);
    const futureIn = serviceOver(
      txOver({ now: '2026-11-20T03:00:00.000Z' }).tx,
    );
    await expectError(
      futureIn.put(
        owner,
        EMP,
        '2026-11-20',
        { checkinAt: '2026-11-20T04:00:00Z' },
        'fix',
      ),
      422,
      ErrorCode.ATTENDANCE_INVALID_RANGE,
      'checkinAt cannot be in the future',
    );
    await expectError(
      futureIn.put(
        owner,
        EMP,
        '2026-11-20',
        {
          checkinAt: '2026-11-20T02:00:00Z',
          checkoutAt: '2026-11-20T04:00:00Z',
        },
        'fix',
      ),
      422,
      ErrorCode.ATTENDANCE_INVALID_RANGE,
      'checkoutAt cannot be in the future',
    );
  });

  it('applies a valid times-only correction, spelling instants in the tenant offset', async () => {
    const { tx } = txOver();
    const result = await serviceOver(tx).put(
      owner,
      EMP,
      WORK_DATE,
      {
        checkinAt: '2026-11-20T04:00:00Z',
        checkoutAt: '2026-11-20T19:00:00Z',
      },
      '  Client meeting  ',
    );
    expect(result.override).toEqual({
      status: null,
      checkinAt: '2026-11-20T09:30:00+05:30',
      checkoutAt: '2026-11-21T00:30:00+05:30',
    });
    expect(result.correctedAt).toBe('2026-11-24T15:30:00+05:30');
    expect(mockUpsert).toHaveBeenCalledWith(tx, {
      tenantId: TENANT,
      employeeId: EMP,
      workDate: WORK_DATE,
      status: null,
      manualCheckinAt: '2026-11-20T04:00:00Z',
      manualCheckoutAt: '2026-11-20T19:00:00Z',
      createdBy: OWNER,
    });
    expect(mockInsert).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        note: 'Client meeting',
        oldValue: { status: null, checkinAt: null, checkoutAt: null },
      }),
    );
  });

  it('accepts a check-in-only correction with a null checkout', async () => {
    const { tx } = txOver();
    const result = await serviceOver(tx).put(
      owner,
      EMP,
      WORK_DATE,
      { checkinAt: '2026-11-20T04:00:00Z' },
      'Forgot to punch in',
    );
    expect(result.override).toEqual({
      status: null,
      checkinAt: '2026-11-20T09:30:00+05:30',
      checkoutAt: null,
    });
    expect(mockUpsert).toHaveBeenCalledWith(tx, {
      tenantId: TENANT,
      employeeId: EMP,
      workDate: WORK_DATE,
      status: null,
      manualCheckinAt: '2026-11-20T04:00:00Z',
      manualCheckoutAt: null,
      createdBy: OWNER,
    });
    expect(mockInsert).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        oldValue: { status: null, checkinAt: null, checkoutAt: null },
        newValue: {
          status: null,
          checkinAt: '2026-11-20T09:30:00+05:30',
          checkoutAt: null,
        },
      }),
    );
  });
});
