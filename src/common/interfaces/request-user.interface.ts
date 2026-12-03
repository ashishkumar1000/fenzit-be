import { Role } from '../enums/role.enum';

/**
 * The caller, as the backend sees them on this request. Built by
 * JwtAuthGuard from the database (never from the token): the token only says
 * who the person is.
 */
export interface RequestUser {
  userId: string;
  /** The company this request acts on. Null when the person has no company
   *  (or is a platform admin who named none). */
  tenantId: string | null;
  /** `platform_admin` for fenzit staff, the membership role otherwise, or null
   *  when the person has no active membership. */
  role: Role | null;
  platformAdmin: boolean;
  /** Story 28-2: true when the caller is the owner of `tenantId`. Always set
   *  by JwtAuthGuard from the database; optional only so hand-built test
   *  users need not name it. A missing value means false. Never true for
   *  Fenzit staff. */
  isOwner?: boolean;
  rawJwt: string;
}
