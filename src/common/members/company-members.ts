import { SupabaseClient } from '@supabase/supabase-js';
import { MembershipRole } from '../enums/role.enum';

/**
 * One person in one company: the membership (role, status, employee code)
 * joined to the identity (name, phone). The single place the backend answers
 * "who is in this company", so every reader filters by company the same way
 * and a removed member is excluded unless the caller asks for history.
 */
export interface CompanyMember {
  /** The membership row's id — the key the app-module overrides use. */
  membershipId: string;
  userId: string;
  name: string | null;
  /** The linked login email, or null — shown under the name on the console. */
  email: string | null;
  countryCode: string;
  phoneNumber: string;
  employeeCode: string;
  role: MembershipRole;
  /**
   * `invited` = not signed in yet, `active` = a live member, `deactivated` =
   * parked by the owner (keeps the row and every record, but holds no live
   * membership — the auth resolver counts only `active`), `removed` = gone.
   */
  status: 'invited' | 'active' | 'deactivated' | 'removed';
  createdAt: string;
  /**
   * Storage key of the person's photo, or null. Internal: callers turn it into
   * a short-lived link (see member-avatars.ts) and never return the key itself.
   */
  avatarKey: string | null;
  /** Job switches (CAP-1). Meaningful for employees; false / true for others. */
  canCreateJobs: boolean;
  jobApprovalRequired: boolean;
  /** Story 28-2: this member is the company owner (never removed, deactivated or demoted). */
  isOwner: boolean;
  /** Present only when `withSkills` was requested. */
  skills?: Array<{ id: string; name: string }>;
}

export interface CompanyMemberFilter {
  role?: MembershipRole;
  /** Leave the company owner out (attendance, leave and payroll never track the owner). */
  excludeOwner?: boolean;
  userIds?: string[];
  /** Include `removed` members (history views). Default: false. */
  includeRemoved?: boolean;
  /** Include disabled accounts (history reads that must still show names). Default: false. */
  includeDisabled?: boolean;
  withSkills?: boolean;
  /**
   * Resolve each member's `createJobs` from the employee-app module view.
   * Default true; a caller that only needs names and photos (attendance
   * screens) sets false to skip the second read.
   */
  withJobSettings?: boolean;
}

interface MemberRow {
  id: string;
  user_id: string;
  role: MembershipRole;
  status: CompanyMember['status'];
  employee_code: string;
  created_at: string;
  job_approval_required: boolean;
  is_owner: boolean;
  users: {
    name: string | null;
    email: string | null;
    country_code: string;
    phone_number: string;
    disabled: boolean;
    avatar_key: string | null;
    user_skills?: Array<{
      skills:
        | { id: string; name: string }
        | Array<{ id: string; name: string }>
        | null;
    }> | null;
  } | null;
}

// memberships has two keys to users (user_id, invited_by): name the one we want.
const USER_EMBED = 'users!memberships_user_id_fkey';

export async function listCompanyMembers(
  admin: SupabaseClient,
  tenantId: string,
  filter: CompanyMemberFilter = {},
): Promise<CompanyMember[]> {
  if (filter.userIds && filter.userIds.length === 0) {
    return [];
  }
  const userCols = filter.withSkills
    ? 'name, email, country_code, phone_number, disabled, avatar_key, user_skills(skills(id, name))'
    : 'name, email, country_code, phone_number, disabled, avatar_key';

  let qb = admin
    .from('memberships')
    .select(
      `id, user_id, role, status, employee_code, created_at, job_approval_required, is_owner, ${USER_EMBED}(${userCols})`,
    )
    .eq('tenant_id', tenantId)
    .order('created_at', { ascending: true });

  if (filter.role) qb = qb.eq('role', filter.role);
  if (filter.excludeOwner) qb = qb.eq('is_owner', false);
  if (filter.userIds) qb = qb.in('user_id', filter.userIds);
  if (!filter.includeRemoved) qb = qb.neq('status', 'removed');

  const { data, error } = await qb;
  if (error) {
    throw error;
  }

  const rows = (data ?? []) as unknown as MemberRow[];
  // `create_jobs` moved from the membership column to the resolved app-module
  // map (SPEC-employee-app-visibility): one extra PK-indexed read for the page,
  // never a second source of truth. A removed member has no view row and
  // therefore cannot create jobs, which is the correct answer.
  const createJobs =
    filter.withJobSettings === false
      ? new Map<string, boolean>()
      : await readCreateJobsByMembership(
          admin,
          tenantId,
          rows.map((row) => row.id),
        );

  // A disabled person is not part of the team (they cannot sign in), so they
  // are left out of every member read. A membership with no identity row is
  // skipped: there is no name or phone to show.
  return rows
    .filter(
      (row) =>
        row.users !== null &&
        (filter.includeDisabled === true || !row.users.disabled),
    )
    .map((row) => ({
      membershipId: row.id,
      userId: row.user_id,
      name: row.users!.name,
      email: row.users!.email ?? null,
      countryCode: row.users!.country_code,
      phoneNumber: row.users!.phone_number,
      employeeCode: row.employee_code,
      role: row.role,
      status: row.status,
      createdAt: row.created_at,
      avatarKey: row.users!.avatar_key ?? null,
      canCreateJobs: createJobs.get(row.id) ?? false,
      jobApprovalRequired: row.job_approval_required,
      isOwner: row.is_owner === true,
      ...(filter.withSkills
        ? {
            skills: (row.users!.user_skills ?? []).flatMap((us) =>
              Array.isArray(us.skills)
                ? us.skills
                : us.skills
                  ? [us.skills]
                  : [],
            ),
          }
        : {}),
    }));
}

/** The member, or null when this person is not (any longer) in the company. */
export async function findCompanyMember(
  admin: SupabaseClient,
  tenantId: string,
  userId: string,
  filter: Omit<CompanyMemberFilter, 'userIds'> = {},
): Promise<CompanyMember | null> {
  const rows = await listCompanyMembers(admin, tenantId, {
    ...filter,
    userIds: [userId],
  });
  return rows[0] ?? null;
}

/**
 * One indexed read of the resolved `create_jobs` value for a page of
 * memberships. The employee-app module map is the single source of truth for
 * "may this person create jobs" since SPEC-employee-app-visibility; the old
 * `memberships.can_create_jobs` column is gone.
 */
export async function readCreateJobsByMembership(
  admin: SupabaseClient,
  tenantId: string,
  membershipIds: string[],
): Promise<Map<string, boolean>> {
  const map = new Map<string, boolean>();
  if (membershipIds.length === 0) return map;
  const { data, error } = await admin
    .from('effective_app_modules_v')
    .select('membership_id, enabled')
    .eq('tenant_id', tenantId)
    .eq('module_key', 'create_jobs')
    .in('membership_id', membershipIds);
  if (error) {
    throw error;
  }
  for (const row of (data ?? []) as Array<{
    membership_id: string;
    enabled: boolean;
  }>) {
    map.set(row.membership_id, row.enabled);
  }
  return map;
}
