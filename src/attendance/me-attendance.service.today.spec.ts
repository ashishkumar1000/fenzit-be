import { Role } from '../common/enums/role.enum';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { MeAttendanceService } from './me-attendance.service';

/**
 * FR-4 summary's Today extension (16-4, 19-6): todayRecord maps open vs
 * closed records with tenant-offset instants and D12 metrics, and the
 * holiday name only appears when the holiday's office scope covers the
 * anchored office.
 */

const TENANT = '11111111-1111-4111-8111-111111111111';
const OFFICE = 'b0000000-0000-4000-8000-0000000000a1';
const tech: RequestUser = {
  userId: '22222222-2222-4222-8222-222222222222',
  tenantId: TENANT,
  role: Role.TECHNICIAN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

type ReadResult = { data: unknown; error: unknown };

function qb(result: ReadResult) {
  const chain: Record<string, jest.Mock> = {};
  for (const method of ['select', 'eq', 'in']) {
    chain[method] = jest.fn(() => chain);
  }
  chain.maybeSingle = jest.fn(() => Promise.resolve(result));
  chain.returns = jest.fn(() => Promise.resolve(result));
  return chain;
}

function summaryAdmin(opts: { record?: ReadResult; holiday?: ReadResult }) {
  const view = qb({
    data: {
      user_id: tech.userId,
      tenant_id: TENANT,
      attendance_enabled: true,
      access_state: 'active',
      attendance_start_date: '2026-01-01',
      enabled_at: '2026-01-01T04:00:00+00:00',
      onboarded_at: null,
      office_id: OFFICE,
      office_name: 'Andheri',
    },
    error: null,
  });
  const rules = qb({
    data: [
      {
        id: 'rule-1',
        valid: '[2026-01-01,)',
        start_time: '09:30:00',
        end_time: '18:30:00',
        late_cutoff_minutes: 0,
        full_day_hours: 8,
        half_day_hours: 4,
      },
    ],
    error: null,
  });
  const empty = qb({ data: [], error: null });
  const officePin = qb({
    data: { latitude: 19.1, longitude: 72.8, radius_m: 100 },
    error: null,
  });
  const holiday = qb(opts.holiday ?? { data: null, error: null });
  const record = qb(opts.record ?? { data: null, error: null });
  const leave = qb({ data: null, error: null });
  const timezone = qb({ data: { timezone: 'Asia/Kolkata' }, error: null });
  const from = jest.fn((table: string) => {
    switch (table) {
      case 'attendance_access_state':
        return view;
      case 'attendance_office_rules':
        return rules;
      case 'attendance_weekly_off_overrides':
      case 'attendance_weekly_off_defaults':
        return empty;
      case 'attendance_offices':
        return officePin;
      case 'holidays':
        return holiday;
      case 'attendance_records':
        return record;
      case 'leave_request_days':
        return leave;
      case 'tenants':
        return timezone;
      default:
        throw new Error(`unexpected table read: ${table}`);
    }
  });
  const rpc = jest.fn(() =>
    Promise.resolve({ data: '2026-11-24', error: null }),
  );
  const factory = {
    createAdmin: () => ({ from, rpc }),
  } as unknown as SupabaseClientFactory;
  return new MeAttendanceService(factory);
}

describe('MeAttendanceService.getSummary today extension', () => {
  it('maps an open record to openRecordView with offset check-in and late metrics', async () => {
    const service = summaryAdmin({
      record: {
        data: {
          work_date: '2026-11-24',
          checkin_at: '2026-11-24T04:00:00Z',
          checkout_at: null,
        },
        error: null,
      },
    });
    const result = await service.getSummary(tech);
    expect(result.todayRecord).toEqual({
      checkinAt: '2026-11-24T09:30:00+05:30',
      checkoutAt: null,
      lateMinutes: 0,
      isLate: false,
      workedMinutes: null,
      earlyCheckout: null,
      earlyCheckoutMinutes: null,
    });
  });

  it('maps a closed record to closedRecordView with worked and early-checkout metrics', async () => {
    const service = summaryAdmin({
      record: {
        data: {
          work_date: '2026-11-24',
          checkin_at: '2026-11-24T04:00:00Z',
          checkout_at: '2026-11-24T13:00:00Z',
        },
        error: null,
      },
    });
    const result = await service.getSummary(tech);
    expect(result.todayRecord).toEqual({
      checkinAt: '2026-11-24T09:30:00+05:30',
      checkoutAt: '2026-11-24T18:30:00+05:30',
      lateMinutes: 0,
      isLate: false,
      workedMinutes: 540,
      earlyCheckout: false,
      earlyCheckoutMinutes: null,
    });
  });

  it('names a holiday scoped to the anchored office and marks the day non-working', async () => {
    const service = summaryAdmin({
      holiday: {
        data: {
          name: 'Diwali',
          scope: 'offices',
          holiday_offices: [{ office_id: OFFICE }],
        },
        error: null,
      },
    });
    const result = await service.getSummary(tech);
    expect(result.today).toMatchObject({
      date: '2026-11-24',
      isHoliday: true,
      holidayName: 'Diwali',
      isWorkingDay: false,
    });
  });

  it('ignores a holiday scoped to a different office', async () => {
    const service = summaryAdmin({
      holiday: {
        data: {
          name: 'Diwali',
          scope: 'offices',
          holiday_offices: [{ office_id: 'another-office' }],
        },
        error: null,
      },
    });
    const result = await service.getSummary(tech);
    expect(result.today).toMatchObject({
      date: '2026-11-24',
      isHoliday: false,
      holidayName: null,
      isWorkingDay: true,
    });
  });
});
