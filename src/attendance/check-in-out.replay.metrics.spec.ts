import type { DayContext } from '../common/day-status/day-context';
import type { RecordRow } from './check-in-out.records.repository';
import { metricsFor } from './check-in-out.replay';

/**
 * D12 metrics for check-in/out with FR-7 half-day expectations: a
 * first-half leave expects check-in from the midpoint, a second-half leave
 * expects checkout by the midpoint, and a missing rule/checkout yields the
 * null-metrics shape.
 */

const TENANT = '11111111-1111-4111-8111-111111111111';
const EMP = '22222222-2222-4222-8222-222222222222';
const OFFICE = 'b0000000-0000-4000-8000-0000000000a1';

function ctx(over: Partial<DayContext> = {}): DayContext {
  return {
    tenantId: TENANT,
    employeeId: EMP,
    workDate: '2026-11-24',
    timezone: 'Asia/Kolkata',
    trackedBase: true,
    tracked: true,
    enableDayGraceBlocks: false,
    officeId: OFFICE,
    officeName: 'Andheri',
    officeLat: 19.1,
    officeLng: 72.8,
    radiusM: 100,
    officeRulesId: 'rule-1',
    startMinute: 570,
    endMinute: 1110,
    midpointMinute: 840,
    lateCutoffMinutes: 0,
    fullDayMinutes: 480,
    halfDayMinutes: 240,
    isWeeklyOff: false,
    holidayId: null,
    holidayName: null,
    isWorkingDay: true,
    leaveState: null,
    leavePart: null,
    leaveRequestId: null,
    ...over,
  };
}

function record(over: Partial<RecordRow> = {}): RecordRow {
  return {
    id: 'rec-1',
    work_date: '2026-11-24',
    office_id: OFFICE,
    office_rules_id: 'rule-1',
    radius_m: 100,
    checkin_at: '2026-11-24T04:15:00.000Z',
    checkout_at: '2026-11-24T11:00:00.000Z',
    ...over,
  };
}

const NO_METRICS = {
  lateMinutes: null,
  isLate: false,
  earlyCheckout: false,
  earlyCheckoutMinutes: null,
};

describe('metricsFor — FR-7 half-day expectations', () => {
  it('measures late minutes against the rule start or first-half midpoint', () => {
    expect(metricsFor(ctx(), 'check_in', record())).toEqual({
      lateMinutes: 15,
      isLate: true,
      earlyCheckout: false,
      earlyCheckoutMinutes: null,
    });
    const firstHalf = ctx({ leavePart: 'first_half' });
    const onTime = metricsFor(
      firstHalf,
      'check_in',
      record({ checkin_at: '2026-11-24T08:30:00.000Z' }), // 14:00 IST
    );
    expect(onTime).toEqual({ ...NO_METRICS, lateMinutes: 0 });
    const late = metricsFor(
      firstHalf,
      'check_in',
      record({ checkin_at: '2026-11-24T08:40:00.000Z' }), // 14:10 IST
    );
    expect(late.lateMinutes).toBe(10);
    expect(late.isLate).toBe(true);
  });

  it('measures early checkout against the rule end or second-half midpoint', () => {
    const early = metricsFor(
      ctx({ leavePart: 'second_half' }),
      'check_out',
      record({ checkout_at: '2026-11-24T08:00:00.000Z' }), // 13:30 IST
    );
    expect(early).toEqual({
      lateMinutes: null,
      isLate: false,
      earlyCheckout: true,
      earlyCheckoutMinutes: 30,
    });
    const onTime = metricsFor(
      ctx(),
      'check_out',
      record({ checkout_at: '2026-11-24T13:00:00.000Z' }), // 18:30 IST
    );
    expect(onTime).toEqual(NO_METRICS);
  });

  it('returns no metrics when the rule or checkout is missing', () => {
    const noRule = ctx({
      startMinute: null,
      endMinute: null,
      midpointMinute: null,
      lateCutoffMinutes: null,
    });
    expect(
      metricsFor(noRule, 'check_in', record({ checkout_at: null })),
    ).toEqual(NO_METRICS);
    expect(
      metricsFor(noRule, 'check_out', record({ checkout_at: null })),
    ).toEqual(NO_METRICS);
    expect(
      metricsFor(ctx(), 'check_out', record({ checkout_at: null })),
    ).toEqual(NO_METRICS);
  });
});
