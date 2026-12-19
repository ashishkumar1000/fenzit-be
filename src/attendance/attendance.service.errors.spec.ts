import { HttpException, HttpStatus } from '@nestjs/common';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { Role } from '../common/enums/role.enum';
import { ErrorCode } from '../common/enums/error-code.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { AttendanceService } from './attendance.service';

/**
 * AttendanceService setup-state read errors (15-2): a failed settings or
 * setup-progress read must fail loud with the pinned 500 body rather than
 * silently returning an empty wizard state.
 */

const TENANT = '11111111-1111-4111-8111-111111111111';
const owner: RequestUser = {
  userId: '55555555-5555-4555-8555-555555555555',
  tenantId: TENANT,
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

function adminOver(errors: { settings?: unknown; progress?: unknown }) {
  const from = jest.fn((table: string) => ({
    select: jest.fn(() => ({
      eq: jest.fn(() => ({
        maybeSingle: jest.fn().mockResolvedValue({
          data: null,
          error:
            table === 'attendance_settings'
              ? (errors.settings ?? null)
              : (errors.progress ?? null),
        }),
      })),
    })),
  }));
  return {
    factory: {
      createAdmin: () => ({ from }),
    } as unknown as SupabaseClientFactory,
    from,
  };
}

async function expectPinned500(service: AttendanceService, message: string) {
  const err = await service
    .getSetupState(owner)
    .catch((e: unknown) => e as HttpException);
  expect(err).toBeInstanceOf(HttpException);
  expect(err.getStatus()).toBe(HttpStatus.INTERNAL_SERVER_ERROR);
  expect((err.getResponse() as { error_code: string }).error_code).toBe(
    ErrorCode.INTERNAL_SERVER_ERROR,
  );
  expect((err.getResponse() as { message: string }).message).toBe(message);
}

describe('AttendanceService.getSetupState read errors', () => {
  it('500s when the attendance settings read fails', async () => {
    const admin = adminOver({ settings: { message: 'settings down' } });
    await expectPinned500(
      new AttendanceService(admin.factory),
      'Failed to read attendance settings',
    );
  });

  it('500s when the setup progress read fails', async () => {
    const admin = adminOver({ progress: { message: 'progress down' } });
    await expectPinned500(
      new AttendanceService(admin.factory),
      'Failed to read attendance setup progress',
    );
  });
});
