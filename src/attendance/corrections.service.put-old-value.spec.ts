import {
  CORRECTIONS_EMPLOYEE as EMP,
  CORRECTIONS_WORK_DATE as WORK_DATE,
  correctionsOwner as owner,
  gridRow,
  mockGrid,
  mockInsert,
  resetCorrectionsMocks,
  serviceOver,
  txOver,
} from './corrections-service-test-builder';

/**
 * CorrectionsService.put old-value seeding (D4): old_value is the day's
 * observable prior shape — an existing override's status/instants, else
 * the record's engine grade with tenant-offset instants, else empty.
 */

beforeEach(() => {
  resetCorrectionsMocks();
});

describe('CorrectionsService.put old-value seeding', () => {
  it('seeds old_value from the record grade when no override exists', async () => {
    mockGrid.mockResolvedValue([
      gridRow({
        record: {
          employee_id: EMP,
          work_date: WORK_DATE,
          checkin_at: '2026-11-20T04:30:00.000Z',
          checkout_at: '2026-11-20T11:00:00.000Z',
          checkin_distance_m: null,
          checkout_distance_m: null,
        },
      }),
    ]);
    const { tx } = txOver();
    await serviceOver(tx).put(
      owner,
      EMP,
      WORK_DATE,
      { status: 'present' },
      'Adjusted',
    );
    expect(mockInsert).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        oldValue: {
          status: 'half_day',
          checkinAt: '2026-11-20T10:00:00+05:30',
          checkoutAt: '2026-11-20T16:30:00+05:30',
        },
        newValue: { status: 'present', checkinAt: null, checkoutAt: null },
      }),
    );
  });

  it('seeds old_value from an existing override', async () => {
    mockGrid.mockResolvedValue([
      gridRow({
        override: {
          employee_id: EMP,
          work_date: WORK_DATE,
          status: 'present',
          manual_checkin_at: '2026-11-20T04:00:00.000Z',
          manual_checkout_at: null,
        },
      }),
    ]);
    const { tx } = txOver();
    await serviceOver(tx).put(
      owner,
      EMP,
      WORK_DATE,
      { status: 'half_day' },
      'Adjusted',
    );
    expect(mockInsert).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        oldValue: {
          status: 'present',
          checkinAt: '2026-11-20T09:30:00+05:30',
          checkoutAt: null,
        },
      }),
    );
  });

  it('seeds both checkoutAt values null from an open attendance record', async () => {
    mockGrid.mockResolvedValue([
      gridRow({
        record: {
          employee_id: EMP,
          work_date: WORK_DATE,
          checkin_at: '2026-11-20T04:30:00.000Z',
          checkout_at: null,
          checkin_distance_m: null,
          checkout_distance_m: null,
        },
      }),
    ]);
    const { tx } = txOver();
    const result = await serviceOver(tx).put(
      owner,
      EMP,
      WORK_DATE,
      { status: 'present' },
      'Open record graded',
    );
    expect(result.override).toEqual({
      status: 'present',
      checkinAt: null,
      checkoutAt: null,
    });
    const audit = mockInsert.mock.calls[0][1] as {
      oldValue: Record<string, unknown>;
      newValue: Record<string, unknown>;
    };
    expect(audit.oldValue).toEqual({
      status: 'checkout_missing',
      checkinAt: '2026-11-20T10:00:00+05:30',
      checkoutAt: null,
    });
    expect(audit.newValue.checkoutAt).toBeNull();
  });
});
