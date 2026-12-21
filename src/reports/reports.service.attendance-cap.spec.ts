import { BadRequestException } from '@nestjs/common';
import { ReportsService } from './reports.service';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { StorageService } from '../storage/storage.service';
import { ReportRegistry } from './registry/report-registry';
import { ATTENDANCE_REPORT_TYPE } from './registry/attendance.definition';
import { ConfigService } from '@nestjs/config';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { ErrorCode } from '../common/enums/error-code.enum';
import { memberRow, membersTable } from '../../test/helpers/member-rows-stub';

const OWNER: RequestUser = {
  userId: 'owner-uuid',
  tenantId: 'tenant-uuid',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const REQUEST_ID = '11111111-1111-4111-8111-111111111111';
const RANGE = { startDate: '2026-08-01', endDate: '2026-08-07' };

function idFor(i: number): string {
  return `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
}

function emptyModuleChain() {
  const builder: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'in']) {
    builder[method] = jest.fn(() => builder);
  }
  builder['then'] = (resolve: (v: unknown) => void) =>
    resolve({ data: [], error: null });
  return builder;
}

function makeService(
  ids: string[],
  memberRows = ids.map((id) => memberRow(id)),
) {
  const inserted: unknown[] = [];
  const single = jest.fn().mockResolvedValue({
    data: {
      id: REQUEST_ID,
      status: 'queued',
      created_at: '2026-09-10T10:00:00Z',
    },
    error: null,
  });
  const insert = jest.fn((payload: unknown) => {
    inserted.push(payload);
    return { select: jest.fn(() => ({ single })) };
  });
  const members = membersTable({
    data: memberRows,
    error: null,
  });
  const settings = {
    select: jest.fn(() => ({
      eq: jest.fn(() => ({
        maybeSingle: jest.fn().mockResolvedValue({
          data: { enabled: true, setup_completed_at: '2026-10-01T05:00:52Z' },
          error: null,
        }),
      })),
    })),
  };
  const enrolments = {
    select: jest.fn(() => ({
      eq: jest.fn(() => ({
        in: jest.fn((_col: string, requested: string[]) =>
          Promise.resolve({
            data: requested.map((employee_id) => ({ employee_id })),
            error: null,
          }),
        ),
      })),
    })),
  };
  const from = jest.fn((table: string) => {
    if (table === 'effective_app_modules_v') return emptyModuleChain();
    if (table === 'memberships') return { select: members.select };
    if (table === 'attendance_settings') return settings;
    if (table === 'attendance_enrolments') return enrolments;
    if (table === 'report_requests') return { insert };
    throw new Error(`unexpected table ${table}`);
  });
  const factory = {
    createAdmin: jest.fn(() => ({ from })),
  } as unknown as SupabaseClientFactory;
  const service = new ReportsService(
    factory,
    {} as StorageService,
    new ReportRegistry(),
    { get: jest.fn() } as unknown as ConfigService,
  );
  return {
    service,
    factory,
    from,
    insert,
    inserted,
    memberFilters: members.filters,
  };
}

describe('ReportsService.createReport — attendance 200-employee cap', () => {
  it('accepts exactly 200 unique technicians and queues the attendance report', async () => {
    const ids = Array.from({ length: 200 }, (_, i) => idFor(i + 1));
    const { service, insert, inserted } = makeService(ids);

    const result = await service.createReport(OWNER, {
      ...RANGE,
      reportType: ATTENDANCE_REPORT_TYPE,
      technicianIds: ids,
    });

    expect(result).toEqual({
      id: REQUEST_ID,
      status: 'queued',
      createdAt: '2026-09-10T10:00:00Z',
    });
    expect(inserted).toEqual([
      expect.objectContaining({
        report_type: ATTENDANCE_REPORT_TYPE,
        params: expect.objectContaining({ technician_ids: ids }),
      }),
    ]);
    expect(insert).toHaveBeenCalledTimes(1);
  });

  it('rejects 201 unique technicians with REPORT_TOO_MANY_TECHNICIANS before any DB call', async () => {
    const ids = Array.from({ length: 201 }, (_, i) => idFor(i + 1));
    const { service, factory, insert } = makeService(ids);

    const error = await service
      .createReport(OWNER, {
        ...RANGE,
        reportType: ATTENDANCE_REPORT_TYPE,
        technicianIds: ids,
      })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as BadRequestException).getResponse()).toEqual({
      error_code: ErrorCode.REPORT_TOO_MANY_TECHNICIANS,
      message: 'You can include at most 200 technicians in one report.',
    });
    expect(factory.createAdmin).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
  });

  it('accepts tracked non-employee members and disabled accounts for an attendance report and requests owner exclusion', async () => {
    const adminId = idFor(1);
    const viewerId = idFor(2);
    const disabledId = idFor(3);
    const { service, inserted, memberFilters } = makeService(
      [],
      [
        memberRow(adminId, { role: Role.COMPANY_ADMIN }),
        memberRow(viewerId, { role: Role.VIEWER }),
        memberRow(disabledId, { disabled: true }),
      ],
    );

    const result = await service.createReport(OWNER, {
      ...RANGE,
      reportType: ATTENDANCE_REPORT_TYPE,
      technicianIds: [adminId, viewerId, disabledId],
    });

    expect(result.id).toBe(REQUEST_ID);
    expect(inserted).toEqual([
      expect.objectContaining({
        params: expect.objectContaining({
          technician_ids: [adminId, viewerId, disabledId],
        }),
      }),
    ]);
    expect(memberFilters).toEqual(
      expect.arrayContaining([
        ['eq', 'tenant_id', 'tenant-uuid'],
        ['eq', 'is_owner', false],
        ['in', 'user_id', [adminId, viewerId, disabledId]],
      ]),
    );
    expect(memberFilters).not.toContainEqual(['eq', 'role', Role.EMPLOYEE]);
    expect(memberFilters).not.toContainEqual(['neq', 'status', 'removed']);
  });

  it('rejects an attendance selection that resolves to no eligible member (owner-only or unknown id)', async () => {
    const ownerLikeId = idFor(1);
    const { service, insert, memberFilters } = makeService([], []);

    const error = await service
      .createReport(OWNER, {
        ...RANGE,
        reportType: ATTENDANCE_REPORT_TYPE,
        technicianIds: [ownerLikeId],
      })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as BadRequestException).getResponse()).toEqual({
      error_code: ErrorCode.VALIDATION_ERROR,
      message: 'technicianIds must all be technicians of your company',
    });
    expect(memberFilters).toContainEqual(['eq', 'is_owner', false]);
    expect(insert).not.toHaveBeenCalled();
  });

  it('rejects a disabled account for the job activity report (employee filter keeps the old default)', async () => {
    const disabledId = idFor(1);
    const { service, insert } = makeService(
      [],
      [memberRow(disabledId, { role: Role.EMPLOYEE, disabled: true })],
    );

    const error = await service
      .createReport(OWNER, {
        startDate: '2026-08-01',
        endDate: '2026-08-07',
        reportType: 'technician_job_activity',
        technicianIds: [disabledId],
      })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as BadRequestException).getResponse()).toEqual({
      error_code: ErrorCode.VALIDATION_ERROR,
      message: 'technicianIds must all be technicians of your company',
    });
    expect(insert).not.toHaveBeenCalled();
  });

  it('keeps the employee-role filter for the job activity report', async () => {
    const employeeId = idFor(1);
    const { service, inserted, memberFilters } = makeService(
      [],
      [memberRow(employeeId, { role: Role.EMPLOYEE })],
    );

    await service.createReport(OWNER, {
      startDate: '2026-08-01',
      endDate: '2026-08-07',
      reportType: 'technician_job_activity',
      technicianIds: [employeeId],
    });

    expect(memberFilters).toEqual(
      expect.arrayContaining([
        ['eq', 'role', Role.EMPLOYEE],
        ['in', 'user_id', [employeeId]],
      ]),
    );
    expect(memberFilters).not.toContainEqual(['eq', 'is_owner', false]);
    expect(inserted).toEqual([
      expect.objectContaining({
        report_type: 'technician_job_activity',
        params: expect.objectContaining({ technician_ids: [employeeId] }),
      }),
    ]);
  });

  it('accepts 201 submitted ids when they dedupe to 200 unique technicians', async () => {
    const ids = Array.from({ length: 200 }, (_, i) => idFor(i + 1));
    const submitted = [...ids, ids[0]];
    const { service, inserted } = makeService(ids);

    const result = await service.createReport(OWNER, {
      ...RANGE,
      reportType: ATTENDANCE_REPORT_TYPE,
      technicianIds: submitted,
    });

    expect(result).toEqual({
      id: REQUEST_ID,
      status: 'queued',
      createdAt: '2026-09-10T10:00:00Z',
    });
    expect(inserted).toEqual([
      expect.objectContaining({
        params: expect.objectContaining({ technician_ids: ids }),
      }),
    ]);
  });
});
