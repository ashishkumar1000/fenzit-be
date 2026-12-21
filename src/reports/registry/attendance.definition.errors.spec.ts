import { InternalServerErrorException } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';
import { attendanceReportDefinition } from './attendance.definition';
import { ErrorCode } from '../../common/enums/error-code.enum';

function chain(result: { data: unknown; error: unknown }) {
  return {
    select: jest.fn().mockReturnThis(),
    eq: jest.fn().mockReturnThis(),
    in: jest.fn().mockResolvedValue(result),
    maybeSingle: jest.fn().mockResolvedValue(result),
  };
}

function adminFor(
  tables: Record<string, { data: unknown; error: unknown }>,
): SupabaseClient {
  return {
    from: jest.fn((table: string) => chain(tables[table])),
  } as unknown as SupabaseClient;
}

const TENANT = 'tenant-uuid';

describe('AttendanceReportDefinition — validation and access read failures', () => {
  const base = {
    start_date: '2026-09-01',
    end_date: '2026-09-07',
    technician_ids: [] as string[],
    office_ids: [] as string[],
  };

  it('refuses raw params without startDate/endDate', () => {
    expect(() =>
      attendanceReportDefinition.validateParams({} as never),
    ).toThrow('startDate and endDate are required for this report');
  });

  it('refuses more than 50 selected offices', () => {
    const officeIds = Array.from(
      { length: 51 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    );
    expect(() =>
      attendanceReportDefinition.validateParams({
        startDate: '2026-09-01',
        endDate: '2026-09-07',
        officeIds,
      }),
    ).toThrow('You can include at most 50 offices in one report.');
  });

  it('maps a settings read error to 500 INTERNAL_SERVER_ERROR', async () => {
    const admin = adminFor({
      attendance_settings: { data: null, error: { message: 'db down' } },
    });
    const error = await attendanceReportDefinition.validateAccess!(
      admin,
      TENANT,
      { ...base },
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as InternalServerErrorException).getResponse()).toEqual({
      error_code: ErrorCode.INTERNAL_SERVER_ERROR,
      message: 'Failed to verify the attendance module',
    });
  });

  it('maps an offices read error to 500 INTERNAL_SERVER_ERROR', async () => {
    const admin = adminFor({
      attendance_settings: {
        data: { enabled: true, setup_completed_at: 'x' },
        error: null,
      },
      attendance_offices: { data: null, error: { message: 'offices down' } },
    });
    const error = await attendanceReportDefinition.validateAccess!(
      admin,
      TENANT,
      { ...base, office_ids: ['o1'] },
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as InternalServerErrorException).getResponse()).toEqual({
      error_code: ErrorCode.INTERNAL_SERVER_ERROR,
      message: 'Failed to verify the selected offices',
    });
  });

  it('maps an enrolments read error to 500 INTERNAL_SERVER_ERROR', async () => {
    const admin = adminFor({
      attendance_settings: {
        data: { enabled: true, setup_completed_at: 'x' },
        error: null,
      },
      attendance_enrolments: {
        data: null,
        error: { message: 'enrolments down' },
      },
    });
    const error = await attendanceReportDefinition.validateAccess!(
      admin,
      TENANT,
      { ...base, technician_ids: ['e1'] },
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as InternalServerErrorException).getResponse()).toEqual({
      error_code: ErrorCode.INTERNAL_SERVER_ERROR,
      message: 'Failed to verify the selected employees',
    });
  });
});
