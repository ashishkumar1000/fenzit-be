import { BadRequestException } from '@nestjs/common';
import { memberRow } from '../../../test/helpers/member-rows-stub';
import type { SupabaseClient } from '@supabase/supabase-js';
import { fetchAttendanceReportData } from './attendance.data';
import type { ReportFetchContext } from './report-definition';

const TENANT = '00000000-0000-4000-8000-000000000001';
const RANGE_PARAMS = {
  start_date: '2026-09-01',
  end_date: '2026-09-07',
  technician_ids: [] as string[],
  office_ids: [] as string[],
};

function makeCtx(
  supabase: SupabaseClient,
  params: ReportFetchContext['params'] = RANGE_PARAMS,
): ReportFetchContext {
  return {
    supabase,
    tenantId: TENANT,
    requestId: 'request-1',
    params,
    maxJobs: 10,
    pg: {} as never,
    maxRows: 100000,
  };
}

describe('fetchAttendanceReportData — read failures and paging boundaries', () => {
  it('refuses non-range params before touching the database', async () => {
    const from = jest.fn();
    const ctx = makeCtx(
      { from } as unknown as SupabaseClient,
      {
        month: '2026-10',
        membershipId: 'membership-uuid',
        payslipId: 'payslip-uuid',
      } as never,
    );
    await expect(fetchAttendanceReportData(ctx)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(from).not.toHaveBeenCalled();
  });

  it('throws a clear error when the tenant name read fails', async () => {
    const supabase = {
      from: jest.fn((table: string) => {
        if (table === 'tenants') {
          const single = jest
            .fn()
            .mockResolvedValue({ data: null, error: { message: 'down' } });
          const eq = jest.fn().mockReturnValue({ single });
          return { select: jest.fn().mockReturnValue({ eq }) };
        }
        throw new Error(`unexpected table ${table}`);
      }),
    } as unknown as SupabaseClient;
    const ctx = makeCtx(supabase, {
      ...RANGE_PARAMS,
      technician_ids: ['e-1'],
    });

    await expect(fetchAttendanceReportData(ctx)).rejects.toThrow(
      'Failed to fetch tenant for report: down',
    );
  });

  it('pages enrolments and fails loudly when a later page errors', async () => {
    let page = 0;
    const supabase = {
      from: jest.fn((table: string) => {
        if (table === 'tenants') {
          const single = jest
            .fn()
            .mockResolvedValue({ data: { company_name: 'Acme' }, error: null });
          const eq = jest.fn().mockReturnValue({ single });
          return { select: jest.fn().mockReturnValue({ eq }) };
        }
        if (table === 'attendance_enrolments') {
          const builder: Record<string, jest.Mock> = {};
          for (const m of ['select', 'eq', 'filter', 'order']) {
            builder[m] = jest.fn(() => builder);
          }
          builder['range'] = jest.fn(() => {
            page += 1;
            if (page === 1) {
              return Promise.resolve({
                data: Array.from({ length: 1000 }, (_, i) => ({
                  employee_id: 'e-1',
                  id: `enr-${i}`,
                })),
                error: null,
              });
            }
            return Promise.resolve({
              data: null,
              error: { message: 'enrolments page failed' },
            });
          });
          return builder;
        }
        throw new Error(`unexpected table ${table}`);
      }),
    } as unknown as SupabaseClient;

    await expect(fetchAttendanceReportData(makeCtx(supabase))).rejects.toThrow(
      'Failed to fetch enrolments for report: enrolments page failed',
    );
    expect(page).toBe(2);
  });

  it('throws a clear error when the member names read fails', async () => {
    const supabase = {
      from: jest.fn((table: string) => {
        if (table === 'tenants') {
          const single = jest
            .fn()
            .mockResolvedValue({ data: { company_name: 'Acme' }, error: null });
          const eq = jest.fn().mockReturnValue({ single });
          return { select: jest.fn().mockReturnValue({ eq }) };
        }
        if (table === 'memberships') {
          const builder: Record<string, jest.Mock> = {};
          for (const m of ['select', 'eq', 'order', 'in', 'neq']) {
            builder[m] = jest.fn(() => builder);
          }
          builder['then'] = jest.fn(
            (resolve: (v: unknown) => void, reject?: (e: unknown) => void) =>
              Promise.resolve({
                data: null,
                error: { message: 'members down' },
              }).then(resolve, reject),
          );
          return builder;
        }
        throw new Error(`unexpected table ${table}`);
      }),
    } as unknown as SupabaseClient;
    const ctx = makeCtx(supabase, {
      ...RANGE_PARAMS,
      technician_ids: ['e-1'],
    });

    await expect(fetchAttendanceReportData(ctx)).rejects.toThrow(
      'Failed to fetch members for report: members down',
    );
  });

  function attemptSupabase(pages: Array<{ data: unknown; error: unknown }>) {
    const rangeCalls: Array<[number, number]> = [];
    let page = 0;
    const from = jest.fn((table: string) => {
      if (table === 'tenants') {
        const single = jest
          .fn()
          .mockResolvedValue({ data: { company_name: 'Acme' }, error: null });
        const eq = jest.fn().mockReturnValue({ single });
        return { select: jest.fn().mockReturnValue({ eq }) };
      }
      if (table === 'memberships') {
        const builder: Record<string, jest.Mock> = {};
        for (const m of ['select', 'eq', 'order', 'in', 'neq']) {
          builder[m] = jest.fn(() => builder);
        }
        builder['then'] = jest.fn(
          (resolve: (v: unknown) => void, reject?: (e: unknown) => void) =>
            Promise.resolve({
              data: [memberRow('e-1')],
              error: null,
            }).then(resolve, reject),
        );
        return builder;
      }
      if (table === 'attendance_attempts') {
        const builder: Record<string, jest.Mock> = {};
        for (const m of ['select', 'eq', 'in', 'neq', 'gte', 'lt', 'order']) {
          builder[m] = jest.fn(() => builder);
        }
        builder['range'] = jest.fn((fromRow: number, toRow: number) => {
          rangeCalls.push([fromRow, toRow]);
          const result = pages[page] ?? { data: [], error: null };
          page += 1;
          return Promise.resolve(result);
        });
        return builder;
      }
      throw new Error(`unexpected table ${table}`);
    });
    return {
      client: { from } as unknown as SupabaseClient,
      rangeCalls,
    };
  }

  function pgEmptyClient() {
    return {
      query: jest.fn(async (text: string) => {
        if (text.includes('attendance_today')) {
          return { rows: [{ today: '2026-09-01' }], rowCount: 1 };
        }
        if (text.includes('from public.tenants')) {
          return { rows: [{ timezone: 'Asia/Kolkata' }], rowCount: 1 };
        }
        if (text.includes('attendance_settings')) {
          return {
            rows: [{ enabled: true, setup_completed_at: new Date() }],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      }),
    };
  }

  const ATTEMPT_PARAMS = {
    ...RANGE_PARAMS,
    start_date: '2026-09-01',
    end_date: '2026-09-01',
    technician_ids: ['e-1'],
  };

  it('throws a clear error when the rejected-attempts read fails', async () => {
    const supa = attemptSupabase([
      { data: null, error: { message: 'attempts down' } },
    ]);
    const ctx = {
      ...makeCtx(supa.client, ATTEMPT_PARAMS),
      pg: pgEmptyClient() as never,
    };

    await expect(fetchAttendanceReportData(ctx)).rejects.toThrow(
      'Failed to fetch attempts for report: attempts down',
    );
  });

  it('pages rejected attempts and fails when a later page errors', async () => {
    const fullPage = Array.from({ length: 1000 }, () => ({
      employee_id: 'e-1',
      outcome: 'too_far',
    }));
    const supa = attemptSupabase([
      { data: fullPage, error: null },
      { data: null, error: { message: 'second page failed' } },
    ]);
    const ctx = {
      ...makeCtx(supa.client, ATTEMPT_PARAMS),
      pg: pgEmptyClient() as never,
    };

    await expect(fetchAttendanceReportData(ctx)).rejects.toThrow(
      'Failed to fetch attempts for report: second page failed',
    );
    expect(supa.rangeCalls).toEqual([
      [0, 999],
      [1000, 1999],
    ]);
  });
});
