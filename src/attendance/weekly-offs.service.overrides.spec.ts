import { HttpException, HttpStatus } from '@nestjs/common';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { Role } from '../common/enums/role.enum';
import { ErrorCode } from '../common/enums/error-code.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { HINT_EMPLOYEE_NOT_ACTIVE } from './attendance-rpc.helpers';
import { SetWeeklyOffOverrideDto } from './dto/weekly-off.dto';
import { WeeklyOffsService } from './weekly-offs.service';

/**
 * Weekly-off overrides (FR-19): listOverrides groups multiple effective-
 * dated rows for the same employee into one view with current + next, and
 * the override RPC's EMPLOYEE_NOT_ACTIVE hint maps to 422
 * ATTENDANCE_EMPLOYEE_NOT_ACTIVE.
 */

const mockReadOverrides = jest.fn();
const mockReadEmployeeNames = jest.fn();
const mockAssertWritable = jest.fn();

jest.mock('./weekly-offs.repository', () => ({
  readOverrides: (...args: unknown[]) => mockReadOverrides(...args),
  readEmployeeNames: (...args: unknown[]) => mockReadEmployeeNames(...args),
  readDefaults: jest.fn(),
  readWeeklyOffConfigured: jest.fn(),
}));
jest.mock('../members/write-guard', () => ({
  assertSubjectWritable: (...args: unknown[]) => mockAssertWritable(...args),
}));

const TENANT = '11111111-1111-4111-8111-111111111111';
const EMP = '22222222-2222-4222-8222-222222222222';
const TODAY = '2026-11-24';
const owner: RequestUser = {
  userId: '55555555-5555-4555-8555-555555555555',
  tenantId: TENANT,
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

function row(over: Record<string, unknown>) {
  return {
    id: 'wo-1',
    tenant_id: TENANT,
    employee_id: EMP,
    valid: '[2026-11-01,)',
    days: [6, 7],
    created_at: '2026-11-01T00:00:00Z',
    updated_at: '2026-11-01T00:00:00Z',
    ...over,
  };
}

function serviceOver(rpc: jest.Mock) {
  const admin = { rpc };
  const factory = {
    createAdmin: () => admin,
  } as unknown as SupabaseClientFactory;
  const storage = {
    presignReadUrl: jest.fn(async (key: string) => `signed:${key}`),
  } as never;
  return new WeeklyOffsService(factory, storage);
}

beforeEach(() => {
  mockReadOverrides.mockReset();
  mockReadEmployeeNames.mockReset();
  mockAssertWritable.mockReset().mockResolvedValue(undefined);
});

describe('WeeklyOffsService.listOverrides', () => {
  it('merges multiple rows for the same employee into current + next', async () => {
    const rpc = jest.fn().mockResolvedValue({ data: TODAY, error: null });
    const rows = [
      row({ id: 'cur', valid: '[2026-11-01,2026-11-25)', days: [6, 7] }),
      row({ id: 'next', valid: '[2026-12-01,)', days: [1] }),
    ];
    mockReadOverrides.mockResolvedValue(rows);
    mockReadEmployeeNames.mockResolvedValue(
      new Map([[EMP, { name: 'Ravi', avatarKey: 'a.png' }]]),
    );

    const result = await serviceOver(rpc).listOverrides(owner);

    expect(result).toEqual([
      {
        employeeId: EMP,
        employeeName: 'Ravi',
        avatarUrl: 'signed:a.png',
        current: {
          days: [6, 7],
          validFrom: '2026-11-01',
          validTo: '2026-11-25',
        },
        next: { days: [1], validFrom: '2026-12-01', validTo: null },
      },
    ]);
    expect(mockReadEmployeeNames).toHaveBeenCalledWith(
      expect.anything(),
      TENANT,
      [EMP],
    );
  });
});

describe('WeeklyOffsService.setOverride errors', () => {
  it('maps the EMPLOYEE_NOT_ACTIVE hint to 422 ATTENDANCE_EMPLOYEE_NOT_ACTIVE', async () => {
    const rpc = jest.fn().mockResolvedValue({
      data: null,
      error: {
        hint: HINT_EMPLOYEE_NOT_ACTIVE,
        message: 'employee not active',
      },
    });
    const dto = Object.assign(new SetWeeklyOffOverrideDto(), {
      days: [7],
      effectiveFrom: '2026-11-25',
    });

    const err = await serviceOver(rpc)
      .setOverride(owner, EMP, dto)
      .catch((e: unknown) => e as HttpException);

    expect(err).toBeInstanceOf(HttpException);
    expect(err.getStatus()).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
    expect((err.getResponse() as { error_code: string }).error_code).toBe(
      ErrorCode.ATTENDANCE_EMPLOYEE_NOT_ACTIVE,
    );
    expect((err.getResponse() as { message: string }).message).toBe(
      'Employee is not active',
    );
    expect(rpc).toHaveBeenCalledWith('attendance_set_weekly_off_override', {
      p_tenant_id: TENANT,
      p_employee_id: EMP,
      p_days: [7],
      p_effective_from: '2026-11-25',
    });
  });
});
