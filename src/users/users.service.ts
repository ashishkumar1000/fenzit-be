import {
  Injectable,
  InternalServerErrorException,
  Logger,
  ForbiddenException,
} from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { ErrorCode } from '../common/enums/error-code.enum';
import { Role } from '../common/enums/role.enum';
import { listCompanyMembers } from '../common/members/company-members';
import {
  emptyHierarchy,
  MemberHierarchy,
  readMemberHierarchy,
  readSubtreeMemberDirectory,
} from '../common/members/hierarchy';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import {
  avatarUrlFor,
  presignAvatarUrls,
} from '../common/members/member-avatars';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { PaginatedResponse } from '../common/dto/paginated-response.dto';
import {
  APP_MODULE_KEYS,
  emptyAppModuleMap,
  isAppModuleKey,
  type AppModuleKey,
  type AppModuleMap,
} from '../app-modules/app-modules.types';
import {
  encodeCursor,
  decodeCursor,
  CursorScope,
} from '../common/utils/cursor.util';
import { getIstDayRange } from '../common/utils/ist-day-range.util';
import {
  CustomersService,
  CustomerListItem,
} from '../customers/customers.service';
import {
  JobsService,
  JobResponse,
  JobRow,
  JOB_COLUMNS,
} from '../jobs/jobs.service';
import { JobStatus } from '../jobs/enums/job-status.enum';
import { GetProfileQueryDto } from './dto/get-profile-query.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { StorageService } from '../storage/storage.service';
import {
  BusinessTypeItem,
  loadTenantBusinessTypes,
} from '../company/business-types.repo';
import { AVATAR_READ_TTL_SECONDS } from './avatar.constants';

// The shared job SELECT from jobs.service.ts (skill/template embeds included,
// Story 4.5) — imported, not re-declared, so every JobResponse producer can
// never drift out of one column set.
const JOBS_PAGE_SIZE = 50;
// Cursor scope — a cursor minted for another paginated endpoint (e.g. the jobs
// list, which also keys on created_at) is rejected (400) here.
const PROFILE_JOBS_CURSOR_SCOPE: CursorScope = 'profile-jobs';
// Story 3.9 — the today scope keys on scheduled_start (different column and
// sort direction than the default), so its cursors carry their own scope tag:
// a cursor minted for one profile scope is rejected (400) on the other, the
// same rule as the jobs-list timeline scopes.
const PROFILE_JOBS_TODAY_CURSOR_SCOPE: CursorScope = 'profile-jobs-today';

export interface TenantSummary {
  id: string;
  companyName: string;
  gstin: string | null;
  address: string | null;
  stateCode: string;
  upiVpa: string | null;
  /** The company's picked business types, in display order. */
  businessTypes: BusinessTypeItem[];
}

// Story 3.7 — dashboard counts on the job timeline. The three day-buckets
// (today/upcoming/overdue) are mutually exclusive (upcoming starts at the start
// of tomorrow IST), so their sum + completed + cancelled = all jobs. They are
// ACTION counts: finished jobs are excluded from today/overdue (completed/
// cancelled are the all-time totals). Known accepted gap: a FUTURE-dated job
// advanced early to in_progress matches none of the three day-buckets.
export interface JobCounts {
  today: number;
  upcoming: number;
  overdue: number;
  completed: number;
  cancelled: number;
  pending: number;
}

export interface TechnicianSummary {
  id: string;
  /** Per-tenant human reference (EMP-001) — display only, never an authz key. */
  employeeCode: string | null;
  name: string | null;
  countryCode: string;
  phoneNumber: string;
  status: string;
  skills: string[];
  skillIds: string[];
  createdAt: string;
  /** Short-lived link to the technician's photo, or null when none is set. */
  avatarUrl: string | null;
}

/** One person in the caller's team directory (`GET /users/me` `team.members`). */
export interface TeamMemberSummary {
  userId: string;
  name: string | null;
  employeeCode: string;
  /** `active` | `invited` | `deactivated`; an action picks an active person. */
  status: string;
  /** Short-lived link to the person's photo, or null when none is set. */
  avatarUrl: string | null;
}

/**
 * 24-5b — the caller's place in the tree plus the people below them. `members`
 * is the ACTIONABLE subtree (the same rows every team read is scoped to), so
 * it can be smaller than `headcount`, which counts the roster's shape: a
 * disabled member's reports are counted there but pruned from the scope.
 * Filled for employees and viewers only — an admin's roster is `GET /members`.
 */
export interface TeamSummary extends MemberHierarchy {
  members: TeamMemberSummary[];
}

/** The empty block every profile carries when the caller has no team. */
export function emptyTeamSummary(): TeamSummary {
  return { ...emptyHierarchy(), members: [] };
}

/** Server-resolved access for the company subscription. */
export type SubscriptionAccess = 'active' | 'expired';

/** The owner's live trial window (only while the trial is active). */
export interface SubscriptionTrial {
  endsAt: string;
  /** True once the one-time welcome has been recorded for this company. */
  welcomeSeen: boolean;
}

/** Days before the plan end when the renewal reminder starts showing. */
export const RENEWAL_REMINDER_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Access is resolved from the stored date and the server clock. A missing or
 * unreadable date is active: the roadblock must fail safe, exactly as the app
 * already does, while owner writes stay guarded separately.
 */
export function subscriptionAccess(
  validityUntil: string | null,
  nowMs: number = Date.now(),
): SubscriptionAccess {
  if (!validityUntil) return 'active';
  const until = Date.parse(validityUntil);
  if (!Number.isFinite(until)) return 'active';
  return nowMs >= until ? 'expired' : 'active';
}

/** Whole days left while the plan is active, else null. */
export function daysLeftInPlan(
  validityUntil: string | null,
  access: SubscriptionAccess,
  nowMs: number = Date.now(),
): number | null {
  if (access !== 'active' || !validityUntil) return null;
  const until = Date.parse(validityUntil);
  if (!Number.isFinite(until)) return null;
  return Math.max(0, Math.ceil((until - nowMs) / DAY_MS));
}

/** A readable ISO instant, or null for one the database cannot give us. */
function toIsoOrNull(value: string | null): string | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

interface UserProfileBase {
  id: string;
  employeeCode: string | null;
  name: string | null;
  /** The linked login email, or null. Used for email sign-in. */
  email: string | null;
  countryCode: string;
  phoneNumber: string;
  /** The membership status, or null when the person has no company. Null means no access. */
  status: string | null;
  /** Short-lived link to the person's own photo, or null when none is set. */
  avatarUrl: string | null;
  tenant: TenantSummary | null;
  /** Fenzit staff flag (website admin tools). */
  platformAdmin: boolean;
  /**
   * The company's subscription facts. Shared by every role: the app decides
   * who sees the roadblock and the trial surfaces. `access`, `daysLeft` and
   * `renewalDue` are resolved here from `validity_until` and the server clock,
   * so a client clock or a local flag can never extend access. `trial` is
   * non-null only for the company admin while the trial window is live.
   */
  subscription: {
    validUntil: string | null;
    planName: string;
    billingCycle: string;
    autoRenews: boolean;
    access: SubscriptionAccess;
    daysLeft: number | null;
    renewalDue: boolean;
    trial: SubscriptionTrial | null;
  };
  /**
   * 24-5/CAP-5 — the caller's own place in the reporting tree, so a manager
   * who is not an admin can be told "you have a team" without a second
   * endpoint (`GET /members` stays owner-only). Empty for anyone with no
   * company; `headcount`/`directReports` > 0 is the server-endorsed gate for
   * the team UI ("someone with no reports sees no new UI"). 24-5b adds
   * `members`, the directory those roles cannot read from `/members`.
   */
  team: TeamSummary;
  /**
   * SPEC-employee-app-visibility — the resolved employee-app components for
   * this person (`override ?? company ?? catalog default`). The app hides the
   * components that are false; the backend refuses them independently. An
   * owner's map is all true.
   */
  appModules: AppModuleMap;
}

/**
 * The company-wide profile: company admin, viewer, platform admin acting on a
 * company, and a person with no company yet (empty lists, `role` null).
 */
export interface CompanyProfileResponse extends UserProfileBase {
  role: Role.COMPANY_ADMIN | Role.VIEWER | Role.PLATFORM_ADMIN | null;
  technicians: TechnicianSummary[];
  technicianCount: number;
  /** Exact tenant-wide customer total (the `customers` page itself is capped at its page size). */
  customerCount: number;
  customers: PaginatedResponse<CustomerListItem>;
  jobs: PaginatedResponse<ProfileJobResponse>;
  jobCounts: JobCounts;
  /**
   * The same attendance mirror the technician branch carries (2026-09-30):
   * `attendanceEnabled` is the TENANT flag (`attendance_settings.enabled AND
   * setup_completed_at IS NOT NULL` — the view computes it for owner rows
   * too), and it is what gates owner-side entry points (the Home tile). An
   * owner's `attendanceAccess` reads 'none' — owners are never enrolled —
   * but the field stays view-driven, not hardcoded, so the shape survives
   * owner enrolment if it ever exists.
   */
  attendance: AttendanceAccessSummary;
}

export interface EmployeeProfileResponse extends UserProfileBase {
  role: Role.EMPLOYEE;
  skills: string[];
  skillIds: string[];
  jobs: PaginatedResponse<ProfileJobResponse>;
  jobCounts: JobCounts;
  /**
   * Epic 22 — the employee's own job switches, read from the same
   * memberships row the profile already joins (CAP-1): `canCreateJobs` is
   * what the app gates the New Job action on, `jobApprovalRequired` is what
   * tells the creator whether their next submission lands pending or
   * scheduled. The POST /jobs endpoint re-checks both server-side — these
   * fields are display truth, never the guard.
   */
  canCreateJobs: boolean;
  jobApprovalRequired: boolean;
  /**
   * AD-17 (15-7): the attendance access state for first load — identical
   * fields to GET /attendance/me/access, read from the same
   * attendance_access_state view via the admin client (string table name;
   * users never imports the attendance module). First load only — refetches
   * use the light endpoint.
   */
  attendance: AttendanceAccessSummary;
}

export interface AttendanceAccessSummary {
  attendanceEnabled: boolean;
  attendanceAccess: 'none' | 'upcoming' | 'active' | 'history_only';
  attendanceStartDate: string | null;
  onboardedAt: string | null;
  /**
   * Owner attention fact (2026-10): leave requests of the tenant that
   * still have at least one `pending` leave_request_days row — the same
   * "pending queue" definition the owner leave list serves. Rides every
   * mirror branch (owner + technician) from the access view, so the FE
   * stays fail-hidden without a second boot call (view column semantics
   * documented on the migration).
   */
  pendingLeaveRequests: number;
}

// Story 3.9 — every profile job row embeds the same technician/customer
// summaries the GET /jobs/:id detail embed uses (jobs.service.toDetailResponse),
// so the Home dispatch view needs no on-device id→name joins. Story 4.5
// widened JobResponse itself (skill + workflowTemplate + currentStepIndex);
// ProfileJobResponse inherits those fields, so every JobResponse producer
// (detail, list, sync, profile rows, advance result) shares one canonical shape.
export interface ProfileTechnicianEmbed {
  id: string;
  name: string | null;
  countryCode: string;
  phoneNumber: string;
  skills: string[];
  /** Short-lived link to the technician's photo, or null when none is set. */
  avatarUrl: string | null;
}

export interface ProfileCustomerEmbed {
  id: string;
  name: string | null;
  countryCode: string;
  phoneNumber: string;
  address: string | null;
  city: string | null;
}

export type ProfileJobResponse = JobResponse & {
  technician: ProfileTechnicianEmbed;
  customer: ProfileCustomerEmbed;
};

/** `GET /users/me/access` — the access fields only, see `getMyAccess`. */
export interface UserAccessResponse {
  role: Role | null;
  tenant: { id: string } | null;
  platformAdmin: boolean;
}

export type UserProfileResponse =
  CompanyProfileResponse | EmployeeProfileResponse;

interface OwnUserRow {
  id: string;
  name: string | null;
  country_code: string;
  phone_number: string;
  email: string | null;
  avatar_key: string | null;
}

interface TenantRow {
  id: string;
  company_name: string;
  gstin: string | null;
  address: string | null;
  state_code: string;
  upi_vpa: string | null;
  validity_until: string | null;
  plan_name: string;
  billing_cycle: string;
  auto_renews: boolean;
  trial_ends_at: string | null;
  trial_welcome_seen_at: string | null;
}

// PostgREST embeds a to-one/to-many related resource; normalize both possible
// shapes when flattening skills (mirrors UserSkillRow in jobs.service.ts).
interface SkillEmbed {
  id: string;
  name: string;
}

interface UserSkillsEmbedRow {
  skills: SkillEmbed | SkillEmbed[] | null;
}

const EMPTY_JOB_COUNTS: JobCounts = {
  today: 0,
  upcoming: 0,
  overdue: 0,
  completed: 0,
  cancelled: 0,
  pending: 0,
};

/** AD-17 default before a tenant exists — no tenant, no attendance. */
const NO_ATTENDANCE_ACCESS: AttendanceAccessSummary = {
  attendanceEnabled: false,
  attendanceAccess: 'none',
  attendanceStartDate: null,
  onboardedAt: null,
  pendingLeaveRequests: 0,
};

/** 20-1: the view column arrives as a numeric (or a bigint-as-string);
 * a drifted value fails HIDDEN to 0 — the strip stays quiet rather than
 * showing a wrong number. */
function pendingLeaveRequestsMapped(raw: number | string | undefined | null) {
  const n = Number(raw ?? 0);
  return { pendingLeaveRequests: Number.isFinite(n) ? n : 0 };
}

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    private readonly supabaseClientFactory: SupabaseClientFactory,
    private readonly customersService: CustomersService,
    private readonly jobsService: JobsService,
    private readonly storageService: StorageService,
    private readonly pg: PgPoolFactory,
  ) {}

  /**
   * The lean access check: role, company and platform-admin flag, read from
   * the same request user the full profile reads (`JwtAuthGuard` builds it
   * from the database on every request). No extra query, so the app can ask
   * on every foreground without pulling the whole profile. It must never
   * disagree with `GET /users/me` — both answer from that one `RequestUser`.
   */
  getMyAccess(user: RequestUser): UserAccessResponse {
    return {
      role: user.role,
      tenant: user.tenantId ? { id: user.tenantId } : null,
      platformAdmin: user.platformAdmin,
    };
  }

  /**
   * Records the one-time trial welcome as shown. Owner-only and idempotent:
   * the update only lands while `trial_welcome_seen_at` is NULL, so a second
   * device or a reload can never move the original instant. The app calls it
   * as soon as the card is displayed, not only when it is dismissed, so a
   * force-quit cannot show the welcome twice.
   */
  async markTrialWelcomeSeen(
    user: RequestUser,
  ): Promise<{ welcomeSeen: boolean }> {
    if (
      user.platformAdmin ||
      user.role !== Role.COMPANY_ADMIN ||
      !user.tenantId
    ) {
      throw new ForbiddenException({
        error_code: ErrorCode.FORBIDDEN,
        message: 'Only the company owner can acknowledge the trial welcome',
      });
    }
    const now = new Date().toISOString();
    const { error } = await this.supabaseClientFactory
      .createAdmin()
      .from('tenants')
      .update({ trial_welcome_seen_at: now, updated_at: now })
      .eq('id', user.tenantId)
      .is('trial_welcome_seen_at', null);
    if (error) {
      this.logger.error('Failed to record the trial welcome:', {
        error,
        tenantId: user.tenantId,
      });
      throw new InternalServerErrorException({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Could not save the trial welcome',
      });
    }
    return { welcomeSeen: true };
  }

  /**
   * 24-5/CAP-5 — the caller's own hierarchy, plus (24-5b) the people below
   * them. Same helper the admin member pages use, so `team.headcount` here and
   * `headcount` on `GET /members` can never drift. A read failure degrades to
   * the empty block: the profile is the app's boot call and must not 500
   * because a tree read failed.
   */
  private async readOwnTeam(
    tenantId: string,
    userId: string,
    includeDirectory: boolean,
  ): Promise<TeamSummary> {
    let hierarchy: MemberHierarchy = emptyHierarchy();
    try {
      hierarchy = await this.pg.withTransaction(async (tx) => {
        const map = await readMemberHierarchy(tx, tenantId, [userId]);
        return map.get(userId) ?? emptyHierarchy();
      });
    } catch (error: unknown) {
      this.logger.warn('Failed to read own reporting tree for the profile', {
        error,
        userId,
      });
    }
    // Nobody below the caller: nothing to list, and no second query.
    if (!includeDirectory || hierarchy.headcount === 0) {
      return { ...hierarchy, members: [] };
    }
    return {
      ...hierarchy,
      members: await this.readTeamMembers(tenantId, userId),
    };
  }

  /**
   * 24-5b — the caller's actionable subtree in directory form. Its own
   * try/catch: a failed directory costs the picker, never the profile. Rows
   * are name-then-id ordered so two boots of the same tree read identically.
   */
  private async readTeamMembers(
    tenantId: string,
    userId: string,
  ): Promise<TeamMemberSummary[]> {
    try {
      const rows = await this.pg.withTransaction((tx) =>
        readSubtreeMemberDirectory(tx, tenantId, userId),
      );
      const avatarUrls = await presignAvatarUrls(
        this.storageService,
        rows.map((row) => row.avatarKey),
      );
      return rows
        .map((row) => ({
          userId: row.userId,
          name: row.name,
          employeeCode: row.employeeCode,
          status: row.status,
          avatarUrl: avatarUrlFor(avatarUrls, row.avatarKey),
        }))
        .sort((a, b) => {
          if (a.name === b.name) return a.userId.localeCompare(b.userId);
          if (a.name === null) return 1;
          if (b.name === null) return -1;
          return a.name.localeCompare(b.name);
        });
    } catch (error: unknown) {
      this.logger.warn('Failed to read the team directory for the profile', {
        error,
        userId,
      });
      return [];
    }
  }

  async getMyProfile(
    user: RequestUser,
    query: GetProfileQueryDto,
  ): Promise<UserProfileResponse> {
    const admin = this.supabaseClientFactory.createAdmin();

    // 2026-11-28 — the boot call's five head reads fire as ONE batch. The
    // serial version paid a round trip per read, and the app renders nothing
    // until this response lands. None of these reads consumes another's
    // output: the own row, the membership, the reporting tree, the tenant
    // facts and the business-type pick all key off ids the request already
    // carries.
    //
    // Error contract: the four {data, error} reads resolve and are checked in
    // order below. The business-type read rejects instead, so Promise.all is
    // fail-fast on it: its shaped 500 preempts the sibling checks (and their
    // logs) on a co-failure. The client body is the same 500 either way.
    const ownRowQuery = admin
      .from('users')
      .select('id, name, country_code, phone_number, email, avatar_key')
      .eq('id', user.userId)
      .single<OwnUserRow>();

    // The employee code, membership status and Epic-22 job switches live on
    // the membership. A platform admin has none, and a person with no company
    // has none yet.
    type OwnMembershipRow = {
      employee_code: string;
      status: string;
      job_approval_required: boolean;
    };
    const membershipQuery =
      user.tenantId && user.role !== Role.PLATFORM_ADMIN
        ? admin
            .from('memberships')
            .select('employee_code, status, job_approval_required')
            .eq('user_id', user.userId)
            .eq('tenant_id', user.tenantId)
            .maybeSingle<OwnMembershipRow>()
        : null;

    // SPEC-employee-app-visibility: the resolved employee-app map, one view
    // read on the boot path. It replaces the old memberships.can_create_jobs
    // column (create_jobs now lives here) and tells the app which components
    // to show. A read failure fails OPEN to the catalog defaults — the boot
    // call must not break because a preference read did.
    const appModulesQuery = user.tenantId
      ? admin
          .from('effective_app_modules_v')
          .select('module_key, enabled')
          .eq('tenant_id', user.tenantId)
          .eq('user_id', user.userId)
      : null;

    // 24-5/CAP-5: the caller's own place in the tree, so a manager who is not
    // an admin gets a server-endorsed "you have a team". Two indexed reads
    // seeded at this one id (up-chain + down-tree) — no page-wide walk. 24-5b
    // adds the directory itself, for the roles that cannot call GET /members.
    // Never throws — the tree's own catches degrade to an empty summary.
    const teamQuery = user.tenantId
      ? this.readOwnTeam(
          user.tenantId,
          user.userId,
          user.role === Role.EMPLOYEE || user.role === Role.VIEWER,
        )
      : null;

    const tenantQuery = user.tenantId
      ? admin
          .from('tenants')
          .select(
            'id, company_name, gstin, address, state_code, upi_vpa, validity_until, plan_name, billing_cycle, auto_renews, trial_ends_at, trial_welcome_seen_at',
          )
          .eq('id', user.tenantId)
          .single<TenantRow>()
      : null;

    // Unlike the {data, error} reads above, loadTenantBusinessTypes throws on
    // a PostgREST error. Shape that rejection into the same 500 as its
    // siblings here — otherwise a raw error reaches the global filter and the
    // client body changes. Promise.all is fail-fast, so this rejection still
    // wins the batch; on a co-failure this log, not a sibling's, is recorded.
    const businessTypesQuery = user.tenantId
      ? loadTenantBusinessTypes(admin, user.tenantId).catch(
          (error: unknown) => {
            this.logger.error('Failed to fetch tenant business types:', {
              error,
              tenantId: user.tenantId,
            });
            throw new InternalServerErrorException({
              error_code: ErrorCode.INTERNAL_SERVER_ERROR,
              message: 'Failed to fetch profile',
            });
          },
        )
      : null;

    const [
      ownResult,
      memberResult,
      team,
      tenantResult,
      businessTypes,
      moduleResult,
    ] = await Promise.all([
      ownRowQuery,
      membershipQuery,
      teamQuery,
      tenantQuery,
      businessTypesQuery,
      appModulesQuery,
    ]);

    const ownRow = ownResult.data;
    if (ownResult.error || !ownRow) {
      this.logger.error('Failed to fetch own user profile:', {
        error: ownResult.error,
        userId: user.userId,
      });
      throw new InternalServerErrorException({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to fetch profile',
      });
    }

    const membership: OwnMembershipRow | null = memberResult?.data ?? null;
    if (memberResult?.error) {
      this.logger.error('Failed to fetch own membership:', {
        error: memberResult.error,
        userId: user.userId,
      });
      throw new InternalServerErrorException({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to fetch profile',
      });
    }

    // Resolve the employee-app map. Owners keep every surface (the switches
    // never apply to them); a failed read falls back to the catalog defaults,
    // which is today's visible behaviour.
    const appModules = emptyAppModuleMap();
    if (moduleResult?.error) {
      this.logger.warn('Failed to resolve app modules for the profile', {
        error: moduleResult.error,
        userId: user.userId,
      });
    } else {
      for (const row of (moduleResult?.data ?? []) as Array<{
        module_key: AppModuleKey;
        enabled: boolean;
      }>) {
        if (isAppModuleKey(row.module_key)) {
          appModules[row.module_key] = row.enabled;
        }
      }
    }
    if (user.role === Role.COMPANY_ADMIN) {
      for (const key of APP_MODULE_KEYS) appModules[key] = true;
    }

    const base: UserProfileBase = {
      id: ownRow.id,
      employeeCode: membership?.employee_code ?? null,
      name: ownRow.name,
      email: ownRow.email,
      countryCode: ownRow.country_code,
      phoneNumber: ownRow.phone_number,
      status: membership?.status ?? null,
      avatarUrl: ownRow.avatar_key
        ? await this.storageService.presignReadUrl(
            ownRow.avatar_key,
            AVATAR_READ_TTL_SECONDS,
          )
        : null,
      tenant: null,
      platformAdmin: user.platformAdmin,
      subscription: {
        validUntil: null,
        planName: 'Enterprise',
        billingCycle: 'Annual',
        autoRenews: true,
        access: 'active',
        daysLeft: null,
        renewalDue: false,
        trial: null,
      },
      team: team ?? emptyTeamSummary(),
      appModules,
    };

    // No company yet (a new sign-up, a removed member, or a platform admin who
    // named no company) — return a minimal profile rather than erroring; "get
    // my profile" should work before company setup, unlike the write
    // endpoints in auth/jobs.
    if (!user.tenantId) {
      return {
        ...base,
        role: user.role as CompanyProfileResponse['role'],
        technicians: [],
        technicianCount: 0,
        customerCount: 0,
        customers: new PaginatedResponse<CustomerListItem>([], null),
        jobs: new PaginatedResponse<ProfileJobResponse>([], null),
        jobCounts: EMPTY_JOB_COUNTS,
        // No company → the attendance-free default (the view has no row to
        // read).
        attendance: NO_ATTENDANCE_ACCESS,
      };
    }

    const tenantId = user.tenantId;

    const tenantRow = tenantResult?.data ?? null;
    if (tenantResult?.error || !tenantRow) {
      this.logger.error('Failed to fetch tenant for profile:', {
        error: tenantResult?.error,
        tenantId,
      });
      throw new InternalServerErrorException({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to fetch profile',
      });
    }
    const nowMs = Date.now();
    const access = subscriptionAccess(tenantRow.validity_until, nowMs);
    const daysLeft = daysLeftInPlan(tenantRow.validity_until, access, nowMs);
    const trialEndsAt = toIsoOrNull(tenantRow.trial_ends_at);
    const trialEndMs =
      trialEndsAt === null ? Number.NaN : Date.parse(trialEndsAt);
    const trialActive =
      user.role === Role.COMPANY_ADMIN &&
      // Fenzit staff carrying the owner role still see no trial surfaces, the
      // same rule the welcome write enforces — otherwise the banner and the
      // card would recur for staff on every load.
      !user.platformAdmin &&
      access === 'active' &&
      Number.isFinite(trialEndMs) &&
      nowMs < trialEndMs;
    base.subscription = {
      validUntil: toIsoOrNull(tenantRow.validity_until),
      planName: tenantRow.plan_name,
      billingCycle: tenantRow.billing_cycle,
      autoRenews: tenantRow.auto_renews,
      access,
      daysLeft,
      renewalDue: daysLeft !== null && daysLeft <= RENEWAL_REMINDER_DAYS,
      trial:
        trialActive && trialEndsAt !== null
          ? {
              endsAt: trialEndsAt,
              welcomeSeen: tenantRow.trial_welcome_seen_at !== null,
            }
          : null,
    };

    const tenant: TenantSummary = {
      id: tenantRow.id,
      companyName: tenantRow.company_name,
      gstin: tenantRow.gstin,
      address: tenantRow.address,
      stateCode: tenantRow.state_code,
      upiVpa: tenantRow.upi_vpa,
      businessTypes: businessTypes ?? [],
    };

    if (user.role === Role.EMPLOYEE) {
      const [skills, jobs, jobCounts, attendance] = await Promise.all([
        this.getOwnSkills(admin, user.userId),
        this.listProfileJobs(
          tenantId,
          user.userId,
          query.jobsScope,
          query.jobsCursor,
          query.jobsLimit,
        ),
        this.getJobCounts(tenantId, user.userId),
        this.getAttendanceAccess(admin, tenantId, user.userId),
      ]);

      return {
        ...base,
        role: Role.EMPLOYEE,
        tenant,
        skills: skills.map((s) => s.name),
        skillIds: skills.map((s) => s.id),
        jobs,
        jobCounts,
        attendance,
        // Epic 22 — the creator's own switch. It now comes from the resolved
        // employee-app map (SPEC-employee-app-visibility); the wire field is
        // kept for older app builds, and the POST /jobs check re-reads the
        // same map server-side.
        canCreateJobs: appModules.create_jobs,
        jobApprovalRequired: membership?.job_approval_required ?? false,
      };
    }

    const [technicians, customers, jobs, jobCounts, customerCount, attendance] =
      await Promise.all([
        this.listTechnicians(admin, tenantId),
        this.customersService.listCustomers(
          { ...user, tenantId },
          { cursor: query.customersCursor, limit: query.customersLimit },
        ),
        this.listProfileJobs(
          tenantId,
          null,
          query.jobsScope,
          query.jobsCursor,
          query.jobsLimit,
        ),
        this.getJobCounts(tenantId, null),
        this.customersService.countCustomers(tenantId),
        // The owner branch carries the mirror too (2026-09-30): the tenant
        // attendance flag rides the boot call, so the Home entry point needs
        // no second round trip (same AD-17 rationale as the technician side).
        this.getAttendanceAccess(admin, tenantId, user.userId),
      ]);

    return {
      ...base,
      role: user.role,
      tenant,
      technicians,
      technicianCount: technicians.length,
      customerCount,
      customers,
      jobs,
      jobCounts,
      attendance,
    };
  }

  async updateMyProfile(
    user: RequestUser,
    dto: UpdateProfileDto,
  ): Promise<UserProfileResponse> {
    const admin = this.supabaseClientFactory.createAdmin();

    const { error } = await admin
      .from('users')
      .update({ name: dto.name })
      .eq('id', user.userId);

    if (error) {
      this.logger.error('Failed to update own name:', { error });
      throw new InternalServerErrorException({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to update profile',
      });
    }

    return this.getMyProfile(user, {});
  }

  private async listTechnicians(
    admin: SupabaseClient,
    tenantId: string,
  ): Promise<TechnicianSummary[]> {
    let members: Awaited<ReturnType<typeof listCompanyMembers>>;
    try {
      members = await listCompanyMembers(admin, tenantId, {
        role: Role.EMPLOYEE,
        withSkills: true,
        // Names, codes and skills only — this list never reads create jobs.
        withJobSettings: false,
      });
    } catch (error) {
      this.logger.error('Failed to list technicians for profile:', { error });
      throw new InternalServerErrorException({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to fetch profile',
      });
    }

    const avatarUrls = await presignAvatarUrls(
      this.storageService,
      members.map((m) => m.avatarKey),
    );
    return members.map((m) => ({
      id: m.userId,
      employeeCode: m.employeeCode,
      name: m.name,
      countryCode: m.countryCode,
      phoneNumber: m.phoneNumber,
      status: m.status,
      skills: (m.skills ?? []).map((sk) => sk.name),
      skillIds: (m.skills ?? []).map((sk) => sk.id),
      createdAt: m.createdAt,
      avatarUrl: avatarUrlFor(avatarUrls, m.avatarKey),
    }));
  }

  /**
   * AD-17 (15-7): the technician's attendance access for first load, read
   * from the attendance_access_state view via the admin client — the same
   * rows GET /attendance/me/access serves. String table name on purpose:
   * users never imports the attendance module. Fail loud on a read error;
   * a missing row (e.g. a mid-provisioning DB) reads as "no attendance".
   */
  private async getAttendanceAccess(
    admin: SupabaseClient,
    tenantId: string,
    userId: string,
  ): Promise<AttendanceAccessSummary> {
    const { data, error } = await admin
      .from('attendance_access_state')
      .select(
        'attendance_enabled, access_state, attendance_start_date, onboarded_at, pending_leave_requests',
      )
      .eq('user_id', userId)
      .eq('tenant_id', tenantId)
      .maybeSingle<{
        attendance_enabled: boolean;
        access_state: 'none' | 'upcoming' | 'active' | 'history_only';
        attendance_start_date: string | null;
        onboarded_at: string | null;
        pending_leave_requests: number;
      }>();

    if (error) {
      this.logger.error('Failed to read attendance access state:', { error });
      throw new InternalServerErrorException({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to fetch profile',
      });
    }
    if (!data) {
      return NO_ATTENDANCE_ACCESS;
    }
    return {
      attendanceEnabled: data.attendance_enabled,
      attendanceAccess: data.access_state,
      attendanceStartDate: data.attendance_start_date,
      onboardedAt: data.onboarded_at,
      ...pendingLeaveRequestsMapped(data.pending_leave_requests),
    };
  }

  private async getOwnSkills(
    admin: SupabaseClient,
    userId: string,
  ): Promise<SkillEmbed[]> {
    const { data, error } = await admin
      .from('user_skills')
      .select('skills!inner(id, name)')
      .eq('user_id', userId);

    if (error) {
      this.logger.error('Failed to fetch own skills for profile:', { error });
      throw new InternalServerErrorException({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to fetch profile',
      });
    }

    return this.flattenSkills(data ?? []);
  }

  private flattenSkills(rows: UserSkillsEmbedRow[]): SkillEmbed[] {
    return rows
      .flatMap((r) => {
        const s = r.skills;
        if (Array.isArray(s)) return s;
        return s ? [s] : [];
      })
      .filter((skill): skill is SkillEmbed => Boolean(skill?.name));
  }

  /**
   * Cursor-paginated job list for the profile endpoint, with technician and
   * customer embeds on every row (Story 3.9).
   *
   * Default scope ('all', or jobsScope omitted): full history, created_at DESC
   * — byte-for-byte the pre-3.9 query mechanics.
   * Scope 'today': the exclusive IST day window on scheduled_start with no
   * status filter — the same WINDOW mechanics GET /jobs?scope=today uses
   * (Story 3.7; the FE drops completed/cancelled rows from display, the
   * payload stays honest about the window's contents). Like the jobs list,
   * a technician's today view ORs in their in_progress jobs regardless of the
   * window; the owner view keeps the pure window. The SORT intentionally
   * differs: GET /jobs?scope=today keys on created_at DESC, while this
   * dispatch view sorts scheduled_start ASC so the page reads soonest-first.
   * A cursor minted for one scope is rejected (400) on the other.
   * A today cursor replayed after IST midnight still passes the scope check
   * but lands outside the now-shifted window — it returns a short/empty page
   * (never wrong rows); clients refetch page one on the next open.
   */
  private async listProfileJobs(
    tenantId: string,
    technicianId: string | null,
    jobsScope: GetProfileQueryDto['jobsScope'],
    cursor?: string,
    limit?: number,
  ): Promise<PaginatedResponse<ProfileJobResponse>> {
    const admin = this.supabaseClientFactory.createAdmin();
    const pageSize = limit ?? JOBS_PAGE_SIZE;
    const isToday = jobsScope === 'today';
    const cursorScope = isToday
      ? PROFILE_JOBS_TODAY_CURSOR_SCOPE
      : PROFILE_JOBS_CURSOR_SCOPE;

    let qb = admin.from('jobs').select(JOB_COLUMNS).eq('tenant_id', tenantId);

    if (technicianId) {
      qb = qb.eq('technician_id', technicianId);
    }

    if (isToday) {
      // A job waiting for owner approval or rejected is never on the day list (CAP-4, CAP-7).
      qb = qb.not(
        'status',
        'in',
        `(${JobStatus.PENDING_APPROVAL},${JobStatus.REJECTED})`,
      );
      // Zero new IST arithmetic — copy of the jobs-list today window,
      // including its in_progress OR branch for the technician's own view: an
      // active job must not vanish from the profile's Today page when its slot
      // crosses midnight IST. Company admins (technicianId=null) keep the pure
      // day-window view.
      const range = getIstDayRange();
      if (technicianId) {
        qb = qb.or(
          `and(scheduled_start.gte.${range.start.toISOString()},scheduled_start.lt.${range.end.toISOString()}),status.eq.${JobStatus.IN_PROGRESS}`,
        );
      } else {
        qb = qb
          .gte('scheduled_start', range.start.toISOString())
          .lt('scheduled_start', range.end.toISOString());
      }
    }

    if (cursor) {
      const c = decodeCursor(cursor, cursorScope);
      qb = isToday
        ? qb.or(
            `scheduled_start.gt.${c.createdAt},and(scheduled_start.eq.${c.createdAt},id.gt.${c.id})`,
          )
        : qb.or(
            `created_at.lt.${c.createdAt},and(created_at.eq.${c.createdAt},id.lt.${c.id})`,
          );
    }

    const { data, error } = await (
      isToday
        ? qb
            .order('scheduled_start', { ascending: true })
            .order('id', { ascending: true })
        : qb
            .order('created_at', { ascending: false })
            .order('id', { ascending: false })
    ).limit(pageSize + 1);

    if (error) {
      this.logger.error('Failed to list jobs for profile:', { error });
      throw new InternalServerErrorException({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to fetch profile',
      });
    }

    // postgrest-js types to-one embeds as arrays even when they arrive as
    // objects — go through `unknown` for the cast (same as jobs.service).
    const rows = (data ?? []) as unknown as JobRow[];
    const hasMore = rows.length > pageSize;
    const pageRows = hasMore ? rows.slice(0, pageSize) : rows;
    const last = pageRows[pageRows.length - 1];
    const nextCursor =
      hasMore && last
        ? encodeCursor(
            last.id,
            isToday ? last.scheduled_start : last.created_at,
            cursorScope,
          )
        : null;

    const enriched = await this.embedProfileJobs(admin, tenantId, pageRows);

    return new PaginatedResponse(enriched, nextCursor);
  }

  /**
   * Story 3.9 — batched technician/customer embeds for a profile jobs page.
   * Three in-filtered queries total regardless of page size (users, skills,
   * customers); row↔name joins happen in memory. Embed shapes mirror the
   * GET /jobs/:id detail embed (jobs.service.toDetailResponse).
   */
  private async embedProfileJobs(
    admin: SupabaseClient,
    tenantId: string,
    rows: JobRow[],
  ): Promise<ProfileJobResponse[]> {
    if (rows.length === 0) return [];

    const techIds = [...new Set(rows.map((r) => r.technician_id))];
    const customerIds = [...new Set(rows.map((r) => r.customer_id))];

    const [usersRes, skillsRes, customersRes] = await Promise.all([
      // History view: a removed employee's name still shows on their old jobs.
      listCompanyMembers(admin, tenantId, {
        userIds: techIds,
        includeRemoved: true,
        // History shows names and photos; create jobs is not part of it.
        withJobSettings: false,
      }).then(
        (members) => ({
          data: members.map((m) => ({
            id: m.userId,
            name: m.name,
            country_code: m.countryCode,
            phone_number: m.phoneNumber,
            avatar_key: m.avatarKey,
          })),
          error: null as unknown,
        }),
        (error: unknown) => ({ data: null, error }),
      ),
      admin
        .from('user_skills')
        .select('user_id, skills!inner(name)')
        .in('user_id', techIds),
      admin
        .from('customers')
        .select('id, name, country_code, phone_number, address, city')
        .eq('tenant_id', tenantId)
        .in('id', customerIds),
    ]);

    if (usersRes.error || skillsRes.error || customersRes.error) {
      this.logger.error('Failed to fetch profile job embeds:', {
        usersError: usersRes.error,
        skillsError: skillsRes.error,
        customersError: customersRes.error,
      });
      throw new InternalServerErrorException({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to fetch profile',
      });
    }

    type EmbedUserRow = {
      id: string;
      name: string | null;
      country_code: string;
      phone_number: string;
      avatar_key: string | null;
    };
    type EmbedSkillRow = { user_id: string } & UserSkillsEmbedRow;
    type EmbedCustomerRow = {
      id: string;
      name: string | null;
      country_code: string;
      phone_number: string;
      address: string | null;
      city: string | null;
    };

    const usersById = new Map(
      ((usersRes.data ?? []) as EmbedUserRow[]).map((u) => [u.id, u]),
    );
    const skillsByUser = new Map<string, string[]>();
    for (const row of (skillsRes.data ?? []) as EmbedSkillRow[]) {
      for (const skill of this.flattenSkills([row])) {
        const list = skillsByUser.get(row.user_id) ?? [];
        list.push(skill.name);
        skillsByUser.set(row.user_id, list);
      }
    }
    const customersById = new Map(
      ((customersRes.data ?? []) as EmbedCustomerRow[]).map((c) => [c.id, c]),
    );
    const avatarUrls = await presignAvatarUrls(
      this.storageService,
      [...usersById.values()].map((u) => u.avatar_key),
    );

    // A missing users/customers row under an FK can only be a mid-page
    // deletion (data anomaly). It degrades to an id-only embed below — but log
    // the specific ids so the condition is diagnosable from server logs alone
    // (same discipline as jobs detail's missing-embed 500).
    const missingTechIds = rows
      .map((r) => r.technician_id)
      .filter((id) => !usersById.has(id));
    const missingCustomerIds = rows
      .map((r) => r.customer_id)
      .filter((id) => !customersById.has(id));
    if (missingTechIds.length > 0 || missingCustomerIds.length > 0) {
      this.logger.warn('Profile job embeds reference missing rows:', {
        missingTechIds,
        missingCustomerIds,
      });
    }

    return rows.map((row) => {
      const tech = usersById.get(row.technician_id);
      const customer = customersById.get(row.customer_id);
      return {
        ...this.jobsService.toResponse(row),
        // technician_id is NOT NULL, so a missing users row can only be a data
        // anomaly — degrade to an id-only embed rather than dropping the key
        // (clients must never see an "unassigned" profile job).
        technician: {
          id: row.technician_id,
          name: tech?.name ?? null,
          countryCode: tech?.country_code ?? '',
          phoneNumber: tech?.phone_number ?? '',
          skills: skillsByUser.get(row.technician_id) ?? [],
          avatarUrl: avatarUrlFor(avatarUrls, tech?.avatar_key),
        },
        customer: {
          id: row.customer_id,
          name: customer?.name ?? null,
          countryCode: customer?.country_code ?? '',
          phoneNumber: customer?.phone_number ?? '',
          address: customer?.address ?? null,
          city: customer?.city ?? null,
        },
      };
    });
  }

  private async getJobCounts(
    tenantId: string,
    technicianId: string | null,
  ): Promise<JobCounts> {
    const admin = this.supabaseClientFactory.createAdmin();

    // Same boundaries the jobs-list scopes use (Story 3.7): today's IST window
    // is [start, end); upcoming starts at range.end (start of tomorrow IST) and
    // overdue at range.start — the three day-buckets can never overlap.
    const range = getIstDayRange();
    const todayWindowStatuses = [JobStatus.SCHEDULED, JobStatus.IN_PROGRESS];

    // Five independent head:true, count:'exact' queries. Owner counts are
    // tenant-wide; a technician's are scoped to their own jobs.
    const queries = [
      {
        key: 'today' as const,
        build: () =>
          admin
            .from('jobs')
            .select('*', { count: 'exact', head: true })
            .eq('tenant_id', tenantId)
            .gte('scheduled_start', range.start.toISOString())
            .lt('scheduled_start', range.end.toISOString())
            .in('status', todayWindowStatuses),
      },
      {
        key: 'upcoming' as const,
        build: () =>
          admin
            .from('jobs')
            .select('*', { count: 'exact', head: true })
            .eq('tenant_id', tenantId)
            .gte('scheduled_start', range.end.toISOString())
            .eq('status', JobStatus.SCHEDULED),
      },
      {
        key: 'overdue' as const,
        build: () =>
          admin
            .from('jobs')
            .select('*', { count: 'exact', head: true })
            .eq('tenant_id', tenantId)
            .lt('scheduled_start', range.start.toISOString())
            .in('status', todayWindowStatuses),
      },
      {
        key: 'completed' as const,
        build: () =>
          admin
            .from('jobs')
            .select('*', { count: 'exact', head: true })
            .eq('tenant_id', tenantId)
            .eq('status', JobStatus.COMPLETED),
      },
      {
        key: 'cancelled' as const,
        build: () =>
          admin
            .from('jobs')
            .select('*', { count: 'exact', head: true })
            .eq('tenant_id', tenantId)
            .eq('status', JobStatus.CANCELLED),
      },
      {
        key: 'pending' as const,
        build: () =>
          admin
            .from('jobs')
            .select('*', { count: 'exact', head: true })
            .eq('tenant_id', tenantId)
            .eq('status', JobStatus.PENDING_APPROVAL),
      },
    ];

    const results = await Promise.all(
      queries.map((q) => {
        let qb = q.build();
        if (technicianId) {
          qb = qb.eq('technician_id', technicianId);
        }
        return qb;
      }),
    );

    for (const r of results) {
      if (r.error) {
        this.logger.error('Failed to count jobs for profile:', {
          error: r.error,
        });
        throw new InternalServerErrorException({
          error_code: ErrorCode.INTERNAL_SERVER_ERROR,
          message: 'Failed to fetch profile',
        });
      }
    }

    return {
      today: results[0].count ?? 0,
      upcoming: results[1].count ?? 0,
      overdue: results[2].count ?? 0,
      completed: results[3].count ?? 0,
      cancelled: results[4].count ?? 0,
      pending: results[5].count ?? 0,
    };
  }
}
