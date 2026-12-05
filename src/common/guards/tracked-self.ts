import { ForbiddenException } from '@nestjs/common';
import { ErrorCode } from '../enums/error-code.enum';
import type { RequestUser } from '../interfaces/request-user.interface';
import type { Permission } from '../permissions/permissions';

/** The self-service grants: the owner holds them through the admin role but is not tracked. */
export const OWN_PERMISSIONS: ReadonlySet<Permission> = new Set<Permission>([
  'attendance.own',
  'leave.own',
  'payroll.own',
]);

/** Plan 28-20 rule 8: the owner has no attendance, leave or payroll of their own. */
export function assertTrackedSelf(user: Pick<RequestUser, 'isOwner'>): void {
  if (user.isOwner === true) {
    throw new ForbiddenException({
      error_code: ErrorCode.ATTENDANCE_NOT_TRACKED,
      message: 'The owner is not tracked for attendance, leave or pay',
    });
  }
}
