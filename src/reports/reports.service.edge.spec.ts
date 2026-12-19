import { BadRequestException } from '@nestjs/common';
import { ReportsService } from './reports.service';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { StorageService } from '../storage/storage.service';
import { ReportRegistry } from './registry/report-registry';
import { ConfigService } from '@nestjs/config';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { ErrorCode } from '../common/enums/error-code.enum';
import { ReportRequestStatus } from './enums/report-status.enum';

const OWNER: RequestUser = {
  userId: 'owner-uuid',
  tenantId: 'tenant-uuid',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

function makeService(options: {
  registry?: Partial<ReportRegistry>;
  listResult?: { data: unknown; error: unknown };
}) {
  const factory = {
    createAdmin: jest.fn(),
  } as unknown as SupabaseClientFactory;
  const service = new ReportsService(
    factory,
    {} as StorageService,
    (options.registry ?? {}) as ReportRegistry,
    { get: jest.fn() } as unknown as ConfigService,
  );
  return { service, factory };
}

describe('ReportsService — generic-route payslip guard and sparse history row', () => {
  it('refuses a payslip-shaped params payload on the generic create route (400)', async () => {
    const definition = {
      type: 'payslip',
      label: 'Payslip',
      validateParams: jest.fn().mockReturnValue({
        month: '2026-10',
        membershipId: 'membership-uuid',
        payslipId: 'payslip-uuid',
      }),
      fetchData: jest.fn(),
      buildDocument: jest.fn(),
    };
    const { service, factory } = makeService({
      registry: { getOrThrow: jest.fn().mockReturnValue(definition) },
    });

    const error = await service
      .createReport(OWNER, {
        startDate: '2026-10-01',
        endDate: '2026-10-31',
        reportType: 'payslip' as never,
      } as never)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as BadRequestException).getResponse()).toMatchObject({
      error_code: ErrorCode.VALIDATION_ERROR,
      message: 'Payslip PDFs are requested from the payroll payslip endpoints',
    });
    expect(factory.createAdmin).not.toHaveBeenCalled();
  });

  it('maps a payslip request in the history list to a sparse row with null range and counts', async () => {
    const row = {
      id: '11111111-1111-4111-8111-111111111111',
      tenant_id: 'tenant-uuid',
      requested_by: 'owner-uuid',
      report_type: 'payslip',
      params: {
        month: '2026-10',
        membershipId: 'membership-uuid',
        payslipId: 'payslip-uuid',
      },
      status: ReportRequestStatus.READY,
      attempt_count: 1,
      locked_until: null,
      r2_key: null,
      file_size_bytes: null,
      error_code: null,
      created_at: '2026-11-01T00:00:00Z',
      completed_at: '2026-11-01T00:01:00Z',
    };
    const node: Record<string, unknown> = {};
    for (const method of ['select', 'eq', 'or', 'order']) {
      node[method] = jest.fn(() => node);
    }
    node['limit'] = jest.fn().mockResolvedValue({ data: [row], error: null });
    const admin = { from: jest.fn(() => node) };
    const { service, factory } = makeService({
      registry: {
        getOrThrow: jest.fn(),
      },
    });
    (factory.createAdmin as jest.Mock).mockReturnValue(admin);

    const page = await service.listReports(OWNER, {});

    expect(page.data).toEqual([
      {
        id: row.id,
        reportType: 'payslip',
        range: { startDate: null, endDate: null },
        technicianCount: null,
        officeCount: null,
        status: ReportRequestStatus.READY,
        errorCode: null,
        createdAt: '2026-11-01T00:00:00Z',
        completedAt: '2026-11-01T00:01:00Z',
      },
    ]);
    expect(page.nextCursor).toBeNull();
  });

  it('rejects a technician id that is not an employee of the company (400)', async () => {
    const definition = {
      type: 'technician_job_activity',
      label: 'Technician job report',
      maxTechnicianIds: 25,
      validateParams: jest.fn().mockReturnValue({
        start_date: '2026-10-01',
        end_date: '2026-10-31',
        technician_ids: ['00000000-0000-4000-8000-0000000000a1'],
        office_ids: [],
      }),
      fetchData: jest.fn(),
      buildDocument: jest.fn(),
    };
    const memberships: Record<string, jest.Mock> = {};
    for (const m of ['select', 'eq', 'order', 'in', 'neq']) {
      memberships[m] = jest.fn(() => memberships);
    }
    memberships['then'] = jest.fn(
      (resolve: (v: unknown) => void, reject?: (e: unknown) => void) =>
        Promise.resolve({ data: [], error: null }).then(resolve, reject),
    );
    const admin = {
      from: jest.fn((table: string) => {
        if (table === 'memberships') return memberships;
        throw new Error(`unexpected table ${table}`);
      }),
    };
    const { service, factory } = makeService({
      registry: { getOrThrow: jest.fn().mockReturnValue(definition) },
    });
    (factory.createAdmin as jest.Mock).mockReturnValue(admin);

    const error = await service
      .createReport(OWNER, {
        startDate: '2026-10-01',
        endDate: '2026-10-31',
        technicianIds: ['00000000-0000-4000-8000-0000000000a1'],
      })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as BadRequestException).getResponse()).toMatchObject({
      error_code: ErrorCode.VALIDATION_ERROR,
      message: 'technicianIds must all be technicians of your company',
    });
  });
});
