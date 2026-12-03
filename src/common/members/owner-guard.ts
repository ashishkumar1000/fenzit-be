import { ConflictException } from '@nestjs/common';
import { ErrorCode } from '../enums/error-code.enum';

/**
 * Story 28-2 (SR4): each company has one owner, who can never be removed,
 * deactivated or have their role changed through the product. Fenzit support
 * moves the owner by hand. The database refuses it too (the
 * memberships_owner_is_active_admin check); this plain 409 answers first, so
 * the constraint never has to.
 */
const OWNER_PROTECTED_MESSAGE =
  "The owner can't be removed or changed. Contact Fenzit support to change the owner.";

export function ownerProtectedException(): ConflictException {
  return new ConflictException({
    error_code: ErrorCode.OWNER_PROTECTED,
    message: OWNER_PROTECTED_MESSAGE,
  });
}
